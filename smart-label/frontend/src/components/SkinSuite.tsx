import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Collapse,
  DatePicker,
  Input,
  Modal,
  Popconfirm,
  Progress,
  Row,
  Select,
  Space,
  Spin,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import dayjs from "dayjs";
import {
  BarChartOutlined,
  CameraOutlined,
  CheckCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  ExperimentOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  QuestionCircleOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  ShareAltOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import AnnotationWorkspace from "@/components/AnnotationWorkspace";
import { buildSkinReportHtml } from "@/utils/skinReportBuilder";
import { useAuthStore } from "@/stores/authStore";
import { getTask } from "@/api/tasks";
import { listLabels } from "@/api/labels";
import type { LabelDefinition, Task } from "@/types";
import {
  skinSuiteActivate,
  skinSuiteCreateCareEvent,
  skinSuiteCreateSnapshot,
  skinSuiteCreateTestSet,
  skinSuiteDailyResults,
  skinSuiteDayHourly,
  skinSuiteDayScratches,
  skinSuiteDeleteCareEvent,
  skinSuiteDeleteModel,
  skinSuiteDeleteSnapshot,
  skinSuiteDeleteTestSet,
  skinSuiteEvaluate,
  skinSuiteExtendSnapshot,
  skinSuiteListCareEvents,
  skinSuiteListModels,
  skinSuiteListSnapshots,
  skinSuiteListTestSets,
  skinSuiteMediaToken,
  skinSuitePool,
  skinSuitePublishReport,
  skinSuiteTrain,
  skinSuiteUpdateNote,
  skinSuiteUpstreamModels,
} from "@/api/skinSuite";
import type {
  BehaviorSnapshot,
  CareEventCategory,
  SkinCareEvent,
  SkinDailyResultRow,
  SkinDailyResultsResp,
  SkinDayHourlyResp,
  SkinDayScratchTask,
  SkinDayScratchesResp,
  SkinPoolResp,
  SkinPoolRow,
  SkinPublishedReport,
  SkinSuiteEvalReport,
  SkinSuiteEvalResp,
  SkinSuiteModel,
  SkinSuiteTestSet,
  UpstreamBehaviorModel,
} from "@/api/skinSuite";

const { Text } = Typography;

const QUALITY_META: Record<string, { label: string; color: string; desc: string }> = {
  green: { label: "绿灯 ≥16h", color: "green", desc: "完整天：正常训练、更新基线、正常评估" },
  yellow: { label: "黄灯 4-16h", color: "gold", desc: "半断联：不更新基线；未达预警线标数据不足且桥接连抓天数" },
  red: { label: "红灯 <4h", color: "red", desc: "重度断联：跳过训练与评估" },
};

const TIER_COLOR: Record<string, string> = {
  S0: "green",
  S1: "orange",
  S2: "red",
  "断联跳过": "default",
  "数据不足": "gold",
};

const LABEL_SRC_TEXT: Record<string, string> = {
  vet_plus_proxy: "兽医真值优先+人工/代理补齐",
  human_calibrated: "AI特征→人工精标(抗误漏报)",
  proxy_pm: "PM规则代理(零真值)",
  vet_only: "仅兽医照片真值",
};

function TierTag({ v }: { v: string | null | undefined }) {
  if (!v) return <Text type="secondary">-</Text>;
  return <Tag color={TIER_COLOR[v] || "blue"}>{v}</Tag>;
}

function WearBar({ hours, qt }: { hours: number; qt: "green" | "yellow" | "red" }) {
  const pct = Math.min(100, Math.max(0, Math.round((hours / 24) * 100)));
  const bg = qt === "green" ? "#52c41a" : qt === "yellow" ? "#faad14" : "#ff4d4f";
  return (
    <Tooltip title={`有效佩戴 ${hours.toFixed(1)}h / 24h`}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 105 }}>
        <div style={{ flex: 1, height: 8, background: "rgba(255,255,255,0.12)", borderRadius: 4, overflow: "hidden" }}>
          <div style={{ width: `${pct}%`, height: 100 + "%", background: bg }} />
        </div>
        <Text style={{ fontSize: 12, width: 36, textAlign: "right" }}>{hours.toFixed(1)}h</Text>
      </div>
    </Tooltip>
  );
}

function MiniMetricBar({ label, value, inverse = false }: { label: string; value: number | null; inverse?: boolean }) {
  if (value === null || value === undefined) return null;
  const pct = Math.min(100, Math.max(0, value));
  const good = inverse ? pct <= 20 : pct >= 75;
  const mid = inverse ? pct <= 40 : pct >= 55;
  const color = good ? "#52c41a" : mid ? "#faad14" : "#ff4d4f";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, lineHeight: "16px" }}>
      <span style={{ width: 44, color: "var(--sl-text2)" }}>{label}</span>
      <div style={{ flex: 1, height: 6, background: "rgba(255,255,255,0.1)", borderRadius: 3, overflow: "hidden", minWidth: 55 }}>
        <div style={{ width: `${pct}%`, height: "100%", background: color, borderRadius: 3 }} />
      </div>
      <span style={{ width: 42, textAlign: "right", fontWeight: 600, color }}>{pct.toFixed(1)}%</span>
    </div>
  );
}

function ConfusionMatrixHeatmap({ cm }: { cm: number[][] }) {
  const labels = ["S0 正常", "S1 轻度", "S2 重度"];
  const maxVal = Math.max(1, ...cm.flat());
  return (
    <div>
      <Text strong style={{ fontSize: 13 }}>混淆矩阵（行 = 真实档位，列 = 模型预测）</Text>
      <div style={{ display: "grid", gridTemplateColumns: "80px repeat(3, 1fr)", gap: 6, marginTop: 8 }}>
        <div />
        {labels.map((l) => (
          <div key={l} style={{ textAlign: "center", fontSize: 12, color: "var(--sl-text2)" }}>预测 {l}</div>
        ))}
        {labels.map((rowL, r) => (
          <>
            <div key={`r-${r}`} style={{ display: "flex", alignItems: "center", fontSize: 12, color: "var(--sl-text2)" }}>真实 {rowL}</div>
            {[0, 1, 2].map((c) => {
              const v = cm[r]?.[c] ?? 0;
              const alpha = 0.12 + 0.72 * (v / maxVal);
              const bg = r === c ? `rgba(82,196,26,${alpha})` : v > 0 ? `rgba(255,77,79,${alpha})` : "rgba(255,255,255,0.04)";
              return (
                <div
                  key={`${r}-${c}`}
                  style={{
                    background: bg,
                    borderRadius: 6,
                    padding: "10px 6px",
                    textAlign: "center",
                    fontWeight: 700,
                    fontSize: 15,
                    border: r === c ? "1px solid rgba(82,196,26,0.4)" : "1px solid rgba(255,255,255,0.08)",
                  }}
                >
                  {v}
                </div>
              );
            })}
          </>
        ))}
      </div>
    </div>
  );
}

const HEAT_BG: Record<string, string> = {
  S0: "#389e0d",
  S1: "#d46b08",
  S2: "#cf1322",
  "数据不足": "#ad8b00",
  "断联跳过": "#434343",
};

const HEAT_LEGEND_TIP: Record<string, string> = {
  S0: "正常：佩戴 ≥16h 且抓挠处于正常水平",
  S1: "轻度异常：需关注皮肤状态",
  S2: "中重度异常：建议尽快检查皮肤",
  "数据不足": "佩戴 4~16h（需 ≥16h 才算完整数据）：未达预警线时不贸然判 S0 正常，暂标数据不足",
  "断联跳过": "佩戴 <4h（或 0h 无数据）：重度断联，直接跳过评估",
};

const CARE_CAT_META: Record<string, { label: string; short: string; emoji: string; color: string }> = {
  med_bath: { label: "药浴", short: "药浴", emoji: "🛁", color: "#13c2c2" },
  medicine: { label: "用药/注射", short: "用药", emoji: "💉", color: "#eb2f96" },
  deworm: { label: "驱虫", short: "驱虫", emoji: "🐛", color: "#722ed1" },
  bath: { label: "普通洗澡", short: "洗澡", emoji: "🚿", color: "#1677ff" },
  hospital: { label: "送医治疗", short: "送医", emoji: "🏥", color: "#fa541c" },
  other: { label: "其他护理", short: "护理", emoji: "📝", color: "#8c8c8c" },
};

function normSiteName(s?: string): string {
  return (s || "").trim().replace(/狗场$/, "").replace(/^公司/, "").replace(/朗博旺/g, "博朗旺");
}

function careEventsForDog(events: SkinCareEvent[], dogName: string, dogSite?: string): SkinCareEvent[] {
  const ns = normSiteName(dogSite);
  return events.filter((e) => {
    if (e.scope_type === "dog") return (e.dogs || []).includes(dogName);
    const es = normSiteName(e.site);
    return !!es && !!ns && (es === ns || ns.includes(es) || es.includes(ns));
  });
}

function DailyHeatmapCalendar({
  rows,
  selectedDog,
  onSelectDog,
  onInspectCell,
  careEvents = [],
  customRange = null,
  onCustomRangeChange,
}: {
  rows: SkinDailyResultRow[];
  selectedDog: string;
  onSelectDog: (dog: string) => void;
  onInspectCell?: (cell: SkinDailyResultRow) => void;
  careEvents?: SkinCareEvent[];
  customRange?: [string, string] | null;
  onCustomRangeChange?: (r: [string, string] | null) => void;
}) {
  const { allDates, months, datesByMonth, dogs, cellMap, dogMeta, dogSpan } = useMemo(() => {
    const dSet = new Set<string>();
    const gSet = new Set<string>();
    const cMap = new Map<string, SkinDailyResultRow>();
    const mMap = new Map<string, { breed: string; size: string; site: string; intake: string; note: string }>();
    const sMap = new Map<string, { first: string; last: string; count: number }>();
    for (const r of rows) {
      dSet.add(r.date);
      gSet.add(r.dog_name);
      cMap.set(`${r.dog_name}::${r.date}`, r);
      const sp = sMap.get(r.dog_name);
      if (!sp) sMap.set(r.dog_name, { first: r.date, last: r.date, count: 1 });
      else { if (r.date < sp.first) sp.first = r.date; if (r.date > sp.last) sp.last = r.date; sp.count += 1; }
      if (!mMap.has(r.dog_name)) {
        mMap.set(r.dog_name, {
          breed: r.dog_breed || "未填",
          size: r.dog_size || "未填",
          site: (r.dog_site || "未知").replace(/狗场$/, "").replace(/^公司/, ""),
          intake: r.intake_skin_level || "未填",
          note: r.intake_skin_note || "",
        });
      }
    }
    const sortedDates = Array.from(dSet).sort();
    const byM = new Map<string, string[]>();
    for (const d of sortedDates) {
      const ym = d.slice(0, 7);
      const arr = byM.get(ym);
      if (arr) arr.push(d);
      else byM.set(ym, [d]);
    }
    return {
      allDates: sortedDates,
      months: Array.from(byM.keys()).sort(),
      datesByMonth: byM,
      dogs: Array.from(gSet).sort(),
      cellMap: cMap,
      dogMeta: mMap,
      dogSpan: sMap,
    };
  }, [rows]);

  const [activeMonth, setActiveMonth] = useState<string>("");
  const [localRange, setLocalRange] = useState<[string, string] | null>(null);
  const effRange = onCustomRangeChange ? customRange : localRange;
  const setEffRange = (r: [string, string] | null) => {
    if (onCustomRangeChange) onCustomRangeChange(r);
    else setLocalRange(r);
  };

  const curMonth = activeMonth && datesByMonth.has(activeMonth) ? activeMonth : (months[months.length - 1] || "");
  const curIdx = months.indexOf(curMonth);
  const dates = useMemo(() => {
    if (effRange) {
      const [lo, hi] = effRange;
      const inRange = allDates.filter((d) => d >= lo && d <= hi);
      if (inRange.length > 0) return inRange;
      // Fallback: build calendar days if no data in range
      const out: string[] = [];
      let cur = dayjs(lo);
      const end = dayjs(hi);
      while ((cur.isBefore(end) || cur.isSame(end, "day")) && out.length < 62) {
        out.push(cur.format("YYYY-MM-DD"));
        cur = cur.add(1, "day");
      }
      return out;
    }
    return datesByMonth.get(curMonth) || [];
  }, [effRange, allDates, datesByMonth, curMonth]);
  const isCrossMonth = dates.length > 1 && dates[0].slice(0, 7) !== dates[dates.length - 1].slice(0, 7);
  const latestDate = allDates[allDates.length - 1] || "";

  const pickRecentDays = (n: number) => {
    if (!latestDate) return;
    const start = dayjs(latestDate).subtract(n - 1, "day").format("YYYY-MM-DD");
    setEffRange([start, latestDate]);
  };

  const monthDogs = useMemo(() => {
    const active = dogs.filter((dog) => dates.some((d) => cellMap.has(`${dog}::${d}`)));
    const inactive = dogs.filter((dog) => !dates.some((d) => cellMap.has(`${dog}::${d}`)));
    return [...active, ...inactive];
  }, [dogs, dates, cellMap]);

  if (dates.length === 0 || dogs.length === 0) return null;

  return (
    <div style={{ overflowX: "auto", marginBottom: 14 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8, flexWrap: "wrap", gap: 8 }}>
        <Space size={6} wrap>
          <Text strong style={{ fontSize: 13 }}>热力日历（点狗名看曲线 · 点格子看抓挠视频）</Text>
          {months.length > 1 && (
            <Space size={4}>
              <Button size="small" disabled={!!effRange || curIdx <= 0} onClick={() => { setEffRange(null); setActiveMonth(months[curIdx - 1]); }}>
                ‹ 上一月
              </Button>
              {months.map((m) => (
                <Button
                  key={m}
                  size="small"
                  type={!effRange && m === curMonth ? "primary" : "default"}
                  onClick={() => { setEffRange(null); setActiveMonth(m); }}
                >
                  {m.slice(5)}月
                </Button>
              ))}
              <Button size="small" disabled={!!effRange || curIdx >= months.length - 1} onClick={() => { setEffRange(null); setActiveMonth(months[curIdx + 1]); }}>
                下一月 ›
              </Button>
            </Space>
          )}
          <Button
            size="small"
            type={effRange && latestDate && effRange[1] === latestDate && dayjs(effRange[1]).diff(dayjs(effRange[0]), "day") === 13 ? "primary" : "default"}
            onClick={() => pickRecentDays(14)}
          >
            近14天
          </Button>
          <Button
            size="small"
            type={effRange && latestDate && effRange[1] === latestDate && dayjs(effRange[1]).diff(dayjs(effRange[0]), "day") === 29 ? "primary" : "default"}
            onClick={() => pickRecentDays(30)}
          >
            近30天
          </Button>
          {allDates.length > 30 && (
            <Button
              size="small"
              type={effRange && effRange[0] === allDates[0] && effRange[1] === latestDate ? "primary" : "default"}
              onClick={() => setEffRange([allDates[0], latestDate])}
            >
              全部({allDates.length}天)
            </Button>
          )}
          <DatePicker.RangePicker
            size="small"
            style={{ width: 224 }}
            allowClear
            placeholder={["开始日期", "截止日期"]}
            value={effRange ? [dayjs(effRange[0]), dayjs(effRange[1])] : null}
            onChange={(vals) => {
              if (vals && vals[0] && vals[1]) {
                setEffRange([vals[0].format("YYYY-MM-DD"), vals[1].format("YYYY-MM-DD")]);
              } else {
                setEffRange(null);
              }
            }}
          />
          <Tag color="blue" style={{ margin: 0 }}>
            {effRange ? `${effRange[0].slice(5)} ~ ${effRange[1].slice(5)}` : curMonth} · {dates.length}天
          </Tag>
        </Space>
        <Space size={8} style={{ fontSize: 12 }}>
          {Object.entries(HEAT_BG).map(([k, bg]) => (
            <Tooltip key={k} title={HEAT_LEGEND_TIP[k]}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "help" }}>
                <span style={{ width: 12, height: 12, borderRadius: 2, background: bg, display: "inline-block" }} />
                {k === "数据不足" ? "数据不足(4~16h)" : k === "断联跳过" ? "断联跳过(<4h)" : k}
              </span>
            </Tooltip>
          ))}
          {careEvents.length > 0 && (
            <Tooltip title="格子右上角青色圆点表示当天有护理/治疗记录（药浴、用药、驱虫、洗澡、送医等），悬停可看详情；点狗名可在曲线上自动看干预前后抓挠对比">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "help", color: "#5cdbd3" }}>
                <span style={{ width: 8, height: 8, borderRadius: "50%", background: "#13c2c2", border: "1px solid #fff", display: "inline-block" }} />
                护理/治疗
              </span>
            </Tooltip>
          )}
        </Space>
      </div>
      <table style={{ borderCollapse: "separate", borderSpacing: 3, width: "100%", minWidth: Math.max(780, dates.length * 24 + 336) }}>
        <thead>
          <tr>
            <th style={{ width: 78, textAlign: "left", fontSize: 11, color: "var(--sl-text2)" }}>狗名</th>
            <th style={{ width: 74, textAlign: "left", fontSize: 11, color: "var(--sl-text2)" }}>品种</th>
            <th style={{ width: 34, textAlign: "center", fontSize: 11, color: "var(--sl-text2)" }}>体型</th>
            <th style={{ width: 72, textAlign: "left", fontSize: 11, color: "var(--sl-text2)" }}>场地</th>
            <th style={{ width: 52, textAlign: "center", fontSize: 11, color: "var(--sl-text2)" }}>入库</th>
            {dates.map((d, idx) => {
              const isNewMonth = isCrossMonth && idx > 0 && d.slice(0, 7) !== dates[idx - 1].slice(0, 7);
              return (
                <th
                  key={d}
                  style={{
                    fontSize: 10,
                    color: isNewMonth ? "#69b1ff" : "rgba(255,255,255,0.55)",
                    fontWeight: isNewMonth ? 600 : 400,
                    textAlign: "center",
                    padding: "0 1px",
                    borderLeft: isNewMonth ? "2px solid rgba(105,177,255,0.45)" : undefined,
                  }}
                >
                  {isCrossMonth ? (idx === 0 || isNewMonth ? `${d.slice(5, 7)}/${d.slice(8)}` : d.slice(8)) : `${d.slice(8)}日`}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {monthDogs.map((dog) => {
            const isSel = selectedDog === dog;
            const meta = dogMeta.get(dog);
            const inClr = meta?.intake === "正常" ? "green" : meta?.intake === "轻度" ? "gold" : meta?.intake === "中度" ? "orange" : meta?.intake === "重度" ? "red" : "default";
            return (
              <tr key={dog} style={{ background: isSel ? "rgba(24,144,255,0.14)" : undefined }}>
                <td>
                  <Button
                    type={isSel ? "primary" : "link"}
                    size="small"
                    style={{ padding: "0 4px", height: 22, fontSize: 12 }}
                    onClick={() => onSelectDog(isSel ? "__all__" : dog)}
                  >
                    {dog}
                  </Button>
                </td>
                <td style={{ fontSize: 11, color: "var(--sl-text2)", whiteSpace: "nowrap" }}>{meta?.breed}</td>
                <td style={{ textAlign: "center", fontSize: 11, color: "var(--sl-text2)" }}>{meta?.size}</td>
                <td style={{ fontSize: 11, color: "var(--sl-text2)", whiteSpace: "nowrap" }}>{meta?.site}</td>
                <td style={{ textAlign: "center" }}>
                  <Tooltip title={meta?.note || "无入库说明"}>
                    <Tag color={inClr} style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 4px" }}>{meta?.intake}</Tag>
                  </Tooltip>
                </td>
                {!dates.some((d) => cellMap.has(`${dog}::${d}`)) ? (
                  <td colSpan={dates.length}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, height: 22, padding: "0 10px", borderRadius: 4, background: "var(--sl-subtle-bg)", border: "1px dashed var(--sl-subtle-border)", fontSize: 11, color: "var(--sl-text2)" }}>
                      <span>📅 本时段无采集数据</span>
                      {dogSpan.get(dog) && (
                        <>
                          <span>· 实际采集：{dogSpan.get(dog)!.first} ~ {dogSpan.get(dog)!.last}（{dogSpan.get(dog)!.count}天）</span>
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: "0 4px", height: 20, fontSize: 11 }}
                            onClick={() => {
                              const lm = dogSpan.get(dog)!.last.slice(0, 7);
                              setEffRange(null);
                              setActiveMonth(lm);
                            }}
                          >
                            直达 {dogSpan.get(dog)!.last.slice(5, 7)}月 ↗
                          </Button>
                        </>
                      )}
                    </div>
                  </td>
                ) : dates.map((d) => {
                  const cell = cellMap.get(`${dog}::${d}`);
                  const dayCare = careEventsForDog(careEvents, dog, meta?.site).filter((e) => e.date === d);
                  const careColor = dayCare.length > 0 ? (CARE_CAT_META[dayCare[0].category]?.color || "#13c2c2") : "";
                  if (!cell) {
                    return (
                      <td key={d}>
                        <Tooltip
                          title={
                            <div style={{ fontSize: 12 }}>
                              <div>{dog} · {d}：断联跳过（当天无有效 IMU 数据 / 0h）</div>
                              {dayCare.length > 0 && (
                                <div style={{ marginTop: 4, paddingTop: 4, borderTop: "1px solid var(--sl-subtle-border)" }}>
                                  <div style={{ fontWeight: 600, color: "#5cdbd3" }}>💊 当天护理/治疗记录</div>
                                  {dayCare.map((ev) => {
                                    const cm = CARE_CAT_META[ev.category] || CARE_CAT_META.other;
                                    return <div key={ev.id}>• {cm.emoji} [{cm.label}] {ev.title}</div>;
                                  })}
                                </div>
                              )}
                            </div>
                          }
                        >
                          <div style={{ position: "relative", height: 20, borderRadius: 3, background: "var(--sl-subtle-bg)", cursor: "default", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, color: "var(--sl-text3)" }}>
                            ×
                            {dayCare.length > 0 && (
                              <span
                                style={{
                                  position: "absolute",
                                  top: -2,
                                  right: -2,
                                  width: 7,
                                  height: 7,
                                  borderRadius: "50%",
                                  background: careColor,
                                  border: "1px solid #fff",
                                }}
                              />
                            )}
                          </div>
                        </Tooltip>
                      </td>
                    );
                  }
                  const bg = HEAT_BG[cell.ml_tier] || "#1668dc";
                  const vetDiff = cell.vet_grade && cell.ml_tier.startsWith("S") && cell.vet_grade !== cell.ml_tier;
                  const reasonLines = cell.reasons && cell.reasons.length > 0 ? cell.reasons : (cell.reason_summary ? [cell.reason_summary] : []);
                  const feats = cell.top_features || [];
                  const tipNode = (
                    <div style={{ fontSize: 12, lineHeight: 1.5, whiteSpace: "normal", wordBreak: "break-word" }}>
                      <div style={{ fontWeight: 600, marginBottom: 2 }}>
                        {dog}{meta?.breed && meta.breed !== "未填" ? ` (${meta.breed})` : ""} · {d}
                      </div>
                      {dayCare.length > 0 && (
                        <div style={{ margin: "4px 0 6px", padding: "4px 6px", borderRadius: 4, background: "rgba(19, 194, 194, 0.18)", border: "1px solid rgba(19, 194, 194, 0.45)" }}>
                          <div style={{ fontWeight: 600, color: "#5cdbd3", marginBottom: 2 }}>💊 当天护理/治疗记录</div>
                          {dayCare.map((ev) => {
                            const cm = CARE_CAT_META[ev.category] || CARE_CAT_META.other;
                            return (
                              <div key={ev.id}>
                                {cm.emoji} <b>[{cm.label}]</b> {ev.title}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <div>
                        预测：{cell.ml_tier}
                        {cell.ml_proba ? ` (S0:${Math.round(cell.ml_proba[0] * 100)}% S1:${Math.round(cell.ml_proba[1] * 100)}% S2:${Math.round(cell.ml_proba[2] * 100)}%)` : ""}
                        {cell.vet_grade ? ` ｜ 兽医：${cell.vet_grade}` : ""}
                      </div>
                      <div>佩戴：{cell.wear_hours.toFixed(1)}h ｜ 抓挠：{cell.event_count}次 ({cell.scratch_per_h.toFixed(2)}/h){cell.rest_interrupted_count != null ? ` ｜ 打断睡眠：${cell.rest_interrupted_count}次` : ""}</div>
                      {cell.m30_acc != null && cell.m30_acc > 0 && (
                        <div style={{ color: "#95de64" }}>⚡ 活力 (MXACC)：爆发 {cell.m2_acc?.toFixed(2)}g · 运动 {cell.m30_acc.toFixed(2)}g · 精力 {cell.m60_acc?.toFixed(2)}g</div>
                      )}
                      {reasonLines.length > 0 && (
                        <div style={{ marginTop: 5, borderTop: "1px solid var(--sl-subtle-border)", paddingTop: 4 }}>
                          <div style={{ fontWeight: 600, marginBottom: 2 }}>判档原因</div>
                          {reasonLines.map((ln, idx) => <div key={idx}>• {ln}</div>)}
                        </div>
                      )}
                      {feats.length > 0 && (
                        <div style={{ marginTop: 6, borderTop: "1px solid var(--sl-subtle-border)", paddingTop: 5 }}>
                          <div style={{ fontWeight: 600, marginBottom: 2 }}>主导特征维度（条越长话语权越大）</div>
                          <div style={{ fontSize: 10, color: "var(--sl-text2)", marginBottom: 4 }}>
                            红「偏高」= 推向异常(S1/S2) ｜ 绿「正常」= 拉向正常(S0)
                          </div>
                          {feats.map((f) => (
                            <div key={f.key} style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 3 }}>
                              <span style={{ width: 82, color: "var(--sl-text)", flexShrink: 0 }}>{f.label}</span>
                              <div style={{ flex: 1, height: 6, background: "rgba(255,255,255,0.12)", borderRadius: 3, overflow: "hidden" }}>
                                <div style={{ width: `${f.pct}%`, height: "100%", background: f.direction === "up" ? "#ff7875" : "#52c41a" }} />
                              </div>
                              <span style={{ width: 82, textAlign: "right", fontSize: 11, flexShrink: 0, color: f.direction === "up" ? "#ff7875" : "#73d13d" }}>
                                {f.direction === "up" ? "偏高" : "正常"} {f.value_str}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                      {onInspectCell && (
                        <div style={{ marginTop: 5, fontSize: 11, color: "#69b1ff" }}>▶ 点击格子查看当天抓挠明细与视频</div>
                      )}
                    </div>
                  );
                  return (
                    <td key={d}>
                      <Tooltip overlayStyle={{ maxWidth: 390 }} title={tipNode}>
                        <div
                          onClick={() => (onInspectCell ? onInspectCell(cell) : onSelectDog(isSel ? "__all__" : dog))}
                          style={{
                            position: "relative",
                            height: 20,
                            borderRadius: 3,
                            background: bg,
                            cursor: "pointer",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            fontSize: 10,
                            fontWeight: 600,
                            color: "#fff",
                            outline: vetDiff ? "1.5px solid #fff" : undefined,
                          }}
                        >
                          {cell.ml_tier === "S0" ? "" : cell.ml_tier === "S1" ? "1" : cell.ml_tier === "S2" ? "2" : cell.ml_tier === "数据不足" ? "?" : "-"}
                          {dayCare.length > 0 && (
                            <span
                              style={{
                                position: "absolute",
                                top: -6,
                                left: "50%",
                                transform: "translateX(-50%)",
                                background: careColor,
                                color: "#fff",
                                fontSize: 8,
                                fontWeight: 700,
                                lineHeight: "11px",
                                padding: "0 2px",
                                borderRadius: 2,
                                whiteSpace: "nowrap",
                                boxShadow: "0 0 0 1px #141414",
                              }}
                            >
                              {(CARE_CAT_META[dayCare[0].category] || CARE_CAT_META.other).short}
                            </span>
                          )}
                        </div>
                      </Tooltip>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function isoWeekMonday(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = (dt.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  dt.setUTCDate(dt.getUTCDate() - dow);
  return dt.toISOString().slice(0, 10);
}

interface TrendBucket {
  key: string;
  label: string;
  spanText: string;
  rate: number;
  ema: number | null;
  events: number;
  durSec: number;
  wearHours: number;
  nDays: number;
  validDays: number;
  s0: number;
  s1: number;
  s2: number;
  tier: string;
  drillMonth: string;
  rawRow?: SkinDailyResultRow;
}

function fmtDurCn(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0秒";
  if (sec < 120) return `${Math.round(sec)}秒`;
  const mins = sec / 60;
  return mins < 60 ? `${mins.toFixed(1)}分` : `${(mins / 60).toFixed(1)}小时`;
}

function DogScratchTrendSvg({
  dog,
  rows,
  onInspectCell,
  careEvents = [],
  customRange = null,
}: {
  dog: string;
  rows: SkinDailyResultRow[];
  onInspectCell?: (row: SkinDailyResultRow) => void;
  careEvents?: SkinCareEvent[];
  customRange?: [string, string] | null;
}) {
  const chrono = useMemo(
    () => [...rows].filter((r) => r.dog_name === dog).sort((a, b) => a.date.localeCompare(b.date)),
    [dog, rows],
  );
  const dogCareEvents = useMemo(
    () => careEventsForDog(careEvents, dog, chrono[0]?.dog_site).sort((a, b) => a.date.localeCompare(b.date)),
    [careEvents, dog, chrono],
  );
  const careEffectStats = useMemo(() => {
    const validChrono = chrono.filter((r) => r.wear_hours >= 4);
    return [...dogCareEvents].reverse().map((ev) => {
      const before = validChrono.filter((r) => r.date < ev.date).slice(-3);
      const after = validChrono.filter((r) => r.date > ev.date).slice(0, 3);
      const avgBefore = before.length > 0 ? before.reduce((s, r) => s + r.scratch_per_h, 0) / before.length : null;
      const avgAfter = after.length > 0 ? after.reduce((s, r) => s + r.scratch_per_h, 0) / after.length : null;
      const pct = avgBefore !== null && avgBefore > 0.05 && avgAfter !== null ? Math.round(((avgAfter - avgBefore) / avgBefore) * 100) : null;
      return { ev, beforeDays: before.length, afterDays: after.length, avgBefore, avgAfter, pct };
    });
  }, [dogCareEvents, chrono]);
  const availMonths = useMemo(
    () => Array.from(new Set(chrono.map((r) => r.date.slice(0, 7)))).sort(),
    [chrono],
  );
  // granularity: "hour" | "period" | "day" | "week" | "month"
  const [gran, setGran] = useState<"hour" | "period" | "day" | "week" | "month">("day");
  // metric: "rate" (次/h) | "count" (实际次数) | "dur" (实际抓挠时长)
  const [metric, setMetric] = useState<"rate" | "count" | "dur">("rate");
  // range (only for "day"): "recent30" | "all" | "YYYY-MM"
  const [range, setRange] = useState<string>("recent30");
  // focusDate (for "hour" and "period")
  const [focusDate, setFocusDate] = useState<string>("");
  const [hourlyResp, setHourlyResp] = useState<SkinDayHourlyResp | null>(null);
  const [hourlyLoading, setHourlyLoading] = useState<boolean>(false);
  const [includeOutliers, setIncludeOutliers] = useState<boolean>(false);
  // 默认全部显示，可勾选开关每条线
  const [showRaw, setShowRaw] = useState<boolean>(true);
  const [showEma, setShowEma] = useState<boolean>(true);
  const [showPop, setShowPop] = useState<boolean>(true);
  const [showSelf, setShowSelf] = useState<boolean>(true);

  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [boxW, setBoxW] = useState<number>(1120);

  const availDates = useMemo(() => chrono.map((r) => r.date), [chrono]);
  const defaultFocusDate = useMemo(() => {
    for (let i = chrono.length - 1; i >= 0; i--) {
      if (chrono[i].wear_hours >= 4) return chrono[i].date;
    }
    return chrono[chrono.length - 1]?.date || "";
  }, [chrono]);

  const activeFocusDate = focusDate && availDates.includes(focusDate) ? focusDate : defaultFocusDate;
  const focusDateIdx = availDates.indexOf(activeFocusDate);

  useEffect(() => {
    setHoverIdx(null);
    if (range !== "recent30" && range !== "all" && !availMonths.includes(range)) {
      setRange("recent30");
    }
  }, [dog, availMonths, range]);

  useEffect(() => {
    setHoverIdx(null);
  }, [gran, metric, activeFocusDate]);

  useEffect(() => {
    if ((gran !== "hour" && gran !== "period") || !activeFocusDate || !dog) return;
    let alive = true;
    setHourlyLoading(true);
    skinSuiteDayHourly(dog, activeFocusDate)
      .then((res) => { if (alive) setHourlyResp(res); })
      .catch(() => { if (alive) setHourlyResp(null); })
      .finally(() => { if (alive) setHourlyLoading(false); });
    return () => { alive = false; };
  }, [gran, dog, activeFocusDate]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const upd = () => {
      if (el.clientWidth > 200) setBoxW(el.clientWidth);
    };
    upd();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(upd);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, []);

  const visibleDays = useMemo(() => {
    if (customRange) {
      return chrono.filter((r) => r.date >= customRange[0] && r.date <= customRange[1]);
    }
    if (range === "all") return chrono;
    if (range === "recent30") return chrono.slice(-30);
    return chrono.filter((r) => r.date.startsWith(range));
  }, [chrono, range, customRange]);

  const focusRow = useMemo(
    () => chrono.find((r) => r.date === activeFocusDate),
    [chrono, activeFocusDate],
  );

  const buckets: TrendBucket[] = useMemo(() => {
    if (gran === "hour") {
      const hrs = hourlyResp?.hourly || [];
      return hrs.map((h) => ({
        key: `h_${h.hour}`,
        label: h.label,
        spanText: `${activeFocusDate} ${String(h.hour).padStart(2, "0")}:00~${String(h.hour + 1).padStart(2, "0")}:00`,
        rate: h.wear_min > 5 ? +(h.scratch_count / (h.wear_min / 60)).toFixed(2) : h.scratch_count,
        ema: null,
        events: h.scratch_count,
        durSec: h.scratch_dur_sec,
        wearHours: +(h.wear_min / 60).toFixed(2),
        nDays: 1,
        validDays: h.wear_min >= 10 ? 1 : 0,
        s0: h.wear_min >= 10 && h.scratch_count === 0 ? 1 : 0,
        s1: h.scratch_count >= 1 && h.scratch_count <= 2 ? 1 : 0,
        s2: h.scratch_count >= 3 ? 1 : 0,
        tier: !h.has_data || h.wear_min < 5 ? "断联跳过" : h.scratch_count >= 3 ? "S2" : h.scratch_count >= 1 ? "S1" : "S0",
        drillMonth: activeFocusDate.slice(0, 7),
        rawRow: focusRow,
      }));
    }
    if (gran === "period") {
      const ps = hourlyResp?.periods || [];
      return ps.map((p) => ({
        key: `p_${p.key}`,
        label: p.label,
        spanText: `${activeFocusDate} ${p.label}`,
        rate: p.rate,
        ema: null,
        events: p.scratch_count,
        durSec: p.scratch_dur_sec,
        wearHours: p.wear_hours,
        nDays: 1,
        validDays: p.wear_hours >= 0.5 ? 1 : 0,
        s0: p.rate < 0.8 ? 1 : 0,
        s1: p.rate >= 0.8 && p.rate < 2.0 ? 1 : 0,
        s2: p.rate >= 2.0 ? 1 : 0,
        tier: p.wear_hours < 0.2 ? "断联跳过" : p.rate >= 2.0 ? "S2" : p.rate >= 0.8 ? "S1" : "S0",
        drillMonth: activeFocusDate.slice(0, 7),
        rawRow: focusRow,
      }));
    }
    if (gran === "day") {
      return visibleDays.map((r) => ({
        key: r.date,
        label: r.date.slice(5),
        spanText: r.date,
        rate: r.scratch_per_h,
        ema: r.ema3_scratch_per_h,
        events: r.event_count,
        durSec: Number(r.scratch_dur_sec || 0),
        wearHours: r.wear_hours,
        nDays: 1,
        validDays: r.wear_hours >= 4 ? 1 : 0,
        s0: r.ml_tier === "S0" ? 1 : 0,
        s1: r.ml_tier === "S1" ? 1 : 0,
        s2: r.ml_tier === "S2" ? 1 : 0,
        tier: r.ml_tier,
        drillMonth: r.date.slice(0, 7),
        rawRow: r,
      }));
    }
    const groups = new Map<string, SkinDailyResultRow[]>();
    for (const r of chrono) {
      const k = gran === "week" ? isoWeekMonday(r.date) : r.date.slice(0, 7);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(r);
    }
    const sortedKeys = Array.from(groups.keys()).sort();
    return sortedKeys.map((k) => {
      const list = groups.get(k)!;
      const valid = list.filter((r) => r.wear_hours >= 4);
      const useList = includeOutliers || valid.length === 0 ? list : valid;
      const totWear = useList.reduce((s, r) => s + r.wear_hours, 0);
      const totEv = useList.reduce((s, r) => s + r.event_count, 0);
      const totDur = useList.reduce((s, r) => s + Number(r.scratch_dur_sec || 0), 0);
      const rate = totWear > 0 ? totEv / totWear : 0;
      const s0 = list.filter((r) => r.ml_tier === "S0").length;
      const s1 = list.filter((r) => r.ml_tier === "S1").length;
      const s2 = list.filter((r) => r.ml_tier === "S2").length;
      const rated = s0 + s1 + s2;
      let tier = "断联跳过";
      if (rated > 0) {
        if (s2 >= Math.max(2, Math.ceil(rated * 0.35))) tier = "S2";
        else if (s2 > 0 || s1 >= Math.max(1, Math.ceil(rated * 0.25))) tier = "S1";
        else tier = "S0";
      } else if (valid.length > 0) {
        tier = "数据不足";
      }
      const firstDate = list[0].date;
      const lastDate = list[list.length - 1].date;
      return {
        key: k,
        label: gran === "week" ? `${k.slice(5)}周` : `${k.slice(0, 4)}-${k.slice(5)}月`,
        spanText: gran === "week" ? `${firstDate} ~ ${lastDate}` : `${k} 全月`,
        rate,
        ema: null,
        events: totEv,
        durSec: totDur,
        wearHours: totWear,
        nDays: list.length,
        validDays: valid.length,
        s0,
        s1,
        s2,
        tier,
        drillMonth: lastDate.slice(0, 7),
      };
    });
  }, [gran, visibleDays, chrono, includeOutliers, hourlyResp, activeFocusDate, focusRow]);

  // 切换到全历史时自动滚动到最右侧（最新日期）
  useEffect(() => {
    const el = wrapRef.current;
    if (el && (gran !== "day" || range === "all")) {
      el.scrollLeft = el.scrollWidth;
    }
  }, [gran, range, dog, buckets.length]);

  // 该狗自身基线（所有有效绿灯天抓挠频率的中位数，与双基线一致）
  const selfBase = useMemo(() => {
    const greenRates = chrono
      .filter((r) => r.quality_tier === "green")
      .map((r) => r.scratch_per_h)
      .sort((a, b) => a - b);
    if (greenRates.length === 0) return null;
    const mid = Math.floor(greenRates.length / 2);
    return greenRates.length % 2 ? greenRates[mid] : (greenRates[mid - 1] + greenRates[mid]) / 2;
  }, [chrono]);

  if (chrono.length < 2) return null;

  const POP_BASE = 0.65;
  const useMinutes = metric === "dur" && Math.max(0, ...buckets.map((b) => b.durSec)) >= 180;
  const valOf = (b: TrendBucket): number => {
    if (metric === "rate") return b.rate;
    if (metric === "count") return b.events;
    return useMinutes ? b.durSec / 60.0 : b.durSec;
  };
  const fmtVal = (v: number): string => {
    if (metric === "rate") return v.toFixed(2);
    if (metric === "count") return `${Math.round(v)}次`;
    return useMinutes ? `${v.toFixed(1)}分` : `${Math.round(v)}秒`;
  };
  const metricUnit = metric === "rate" ? "次/小时" : metric === "count" ? "实际次数(次)" : (useMinutes ? "抓挠总时长(分钟)" : "抓挠总时长(秒)");

  const H = 240, PL = 52, PR = 28, PT = 28, PB = 34;
  const minStepPx = gran === "hour" ? 42 : gran === "period" ? 180 : gran === "day" ? 40 : gran === "week" ? 76 : 120;
  const chartW = Math.max(boxW - 4, buckets.length * minStepPx + PL + PR);

  // 智能 Y 轴
  const validVals = buckets
    .filter((b) => b.validDays > 0)
    .flatMap((b) => (metric === "rate" && b.ema !== null ? [valOf(b), b.ema] : [valOf(b)]))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  const allVals = buckets
    .flatMap((b) => (metric === "rate" && b.ema !== null ? [valOf(b), b.ema] : [valOf(b)]))
    .filter((v) => Number.isFinite(v));

  let maxY: number;
  const baseFloor = metric === "rate"
    ? Math.max(2.0, showSelf ? (selfBase || 0) * 1.35 : 0, showPop ? POP_BASE * 1.8 : 0)
    : metric === "count" ? 10 : 10;
  if (gran !== "day" || metric !== "rate" || includeOutliers || validVals.length === 0) {
    maxY = Math.max(baseFloor, ...(allVals.length ? allVals : [baseFloor])) * 1.18;
  } else {
    const p95 = validVals[Math.min(validVals.length - 1, Math.floor(validVals.length * 0.95))];
    const maxValid = validVals[validVals.length - 1];
    const cap = maxValid > p95 * 2.2 ? Math.max(p95 * 1.45, 2.0) : maxValid * 1.18;
    maxY = Math.max(baseFloor, cap);
  }

  const xOf = (i: number) =>
    buckets.length <= 1
      ? (PL + chartW - PR) / 2
      : PL + (i / (buckets.length - 1)) * (chartW - PL - PR);
  const yOf = (v: number) => {
    const clamped = Math.min(v, maxY);
    return H - PB - (clamped / maxY) * (H - PT - PB);
  };

  // 主折线
  const rawSegments: string[] = [];
  let curSeg: string[] = [];
  buckets.forEach((b, i) => {
    const skip = gran === "day" && metric === "rate" && !includeOutliers && b.validDays === 0;
    if (skip) {
      if (curSeg.length > 0) {
        rawSegments.push(curSeg.join(" "));
        curSeg = [];
      }
    } else {
      curSeg.push(`${xOf(i).toFixed(1)},${yOf(valOf(b)).toFixed(1)}`);
    }
  });
  if (curSeg.length > 0) rawSegments.push(curSeg.join(" "));

  const emaPts = gran === "day" && metric === "rate"
    ? buckets.map((b, i) => `${xOf(i).toFixed(1)},${yOf(b.ema ?? b.rate).toFixed(1)}`).join(" ")
    : "";

  const labelStep = gran === "day"
    ? (buckets.length <= 32 ? 2 : Math.max(1, Math.ceil(buckets.length / 24)))
    : 1;
  const hovered = hoverIdx !== null && hoverIdx < buckets.length ? buckets[hoverIdx] : null;

  return (
    <div style={{ marginBottom: 14, padding: "12px 14px", background: "var(--sl-subtle-bg)", borderRadius: 8, border: "1px solid rgba(255,255,255,0.08)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
        <Space size={8} wrap>
          <Text strong style={{ fontSize: 13 }}>{dog} · 抓挠趋势（{metricUnit}）</Text>
          {/* 粒度切换：每小时 / 分时段 / 每天 / 每周 / 每月 */}
          <Space.Compact size="small">
            <Button type={gran === "hour" ? "primary" : "default"} onClick={() => setGran("hour")}>每小时</Button>
            <Button type={gran === "period" ? "primary" : "default"} onClick={() => setGran("period")}>分时段</Button>
            <Button type={gran === "day" ? "primary" : "default"} onClick={() => setGran("day")}>每天</Button>
            <Button type={gran === "week" ? "primary" : "default"} onClick={() => setGran("week")}>每周</Button>
            <Button type={gran === "month" ? "primary" : "default"} onClick={() => setGran("month")}>每月</Button>
          </Space.Compact>
          {/* 每小时 / 分时段：日期切换器 */}
          {(gran === "hour" || gran === "period") && (
            <Space size={4}>
              <Button
                size="small"
                disabled={focusDateIdx <= 0}
                onClick={() => focusDateIdx > 0 && setFocusDate(availDates[focusDateIdx - 1])}
              >
                ‹ 前一天
              </Button>
              <Select
                size="small"
                style={{ width: 126 }}
                value={activeFocusDate}
                onChange={setFocusDate}
                options={[...availDates].reverse().map((d) => ({ label: d, value: d }))}
              />
              <Button
                size="small"
                disabled={focusDateIdx < 0 || focusDateIdx >= availDates.length - 1}
                onClick={() => focusDateIdx >= 0 && focusDateIdx < availDates.length - 1 && setFocusDate(availDates[focusDateIdx + 1])}
              >
                后一天 ›
              </Button>
              {hourlyLoading && <Spin size="small" />}
            </Space>
          )}
          {/* 指标切换：频率 / 实际次数 / 抓挠时长 */}
          <Space.Compact size="small">
            <Button type={metric === "rate" ? "primary" : "default"} onClick={() => setMetric("rate")}>频率(次/h)</Button>
            <Button type={metric === "count" ? "primary" : "default"} onClick={() => setMetric("count")}>实际次数</Button>
            <Button type={metric === "dur" ? "primary" : "default"} onClick={() => setMetric("dur")}>抓挠时长</Button>
          </Space.Compact>
          {/* 按天时显示时间窗口快捷切换 */}
          {gran === "day" && (
            <>
              <Space size={4} wrap>
                <Button size="small" type={range === "recent30" ? "primary" : "default"} onClick={() => setRange("recent30")}>
                  近30天
                </Button>
                {availMonths.length > 1 && availMonths.map((m) => (
                  <Button key={m} size="small" type={range === m ? "primary" : "default"} onClick={() => setRange(m)}>
                    {m.slice(5)}月
                  </Button>
                ))}
                <Button size="small" type={range === "all" ? "primary" : "default"} onClick={() => setRange("all")}>
                  全历史({chrono.length}天·可横滑)
                </Button>
              </Space>
              {metric === "rate" && (
                <Tooltip title="勾选后会把断联天(<4h)或极端异常高值也纳入纵轴刻度；默认关闭以防单日尖峰压扁正常趋势">
                  <Checkbox
                    checked={includeOutliers}
                    onChange={(e) => setIncludeOutliers(e.target.checked)}
                    style={{ fontSize: 12 }}
                  >
                    含断联极值
                  </Checkbox>
                </Tooltip>
              )}
            </>
          )}
        </Space>

        {/* 可勾选图例：默认全选，点击可单独显示/隐藏任意线条，鼠标悬停显示大白话讲解 */}
        <Space size={10} wrap style={{ fontSize: 11 }}>
          <Tooltip
            overlayStyle={{ maxWidth: 300 }}
            title={
              metric === "rate"
                ? (gran === "day"
                    ? "当天实际抓挠频率（当日抓挠总次数 ÷ 有效佩戴小时数）。能第一时间看出哪一天突然飙高或回落；取消勾选可暂时隐藏。"
                    : gran === "week"
                      ? "该自然周按有效佩戴小时加权的平均抓挠频率（周总抓挠次数 ÷ 周有效佩戴小时）；取消勾选可暂时隐藏。"
                      : gran === "month"
                        ? "该自然月按有效佩戴小时加权的平均抓挠频率（月总抓挠次数 ÷ 月有效佩戴小时）；取消勾选可暂时隐藏。"
                        : "当前小时/时段内换算后的每小时抓挠频率；取消勾选可暂时隐藏。")
                : metric === "count"
                  ? "每个时间点实际检测到的抓挠总次数（单位：次）；取消勾选可暂时隐藏。"
                  : "每个时间点累计抓挠的总时长（单位：秒或分钟）；取消勾选可暂时隐藏。"
            }
          >
            <Checkbox checked={showRaw} onChange={(e) => setShowRaw(e.target.checked)} style={{ fontSize: 11 }}>
              <span style={{ color: showRaw ? "#69b1ff" : "rgba(255,255,255,0.35)" }}>
                ━━ {metric === "rate" ? (gran === "day" ? "当日频率" : gran === "week" ? "周均频率" : gran === "month" ? "月均频率" : gran === "hour" ? "小时频率" : "时段频率") : metric === "count" ? "实际次数" : "抓挠时长"}
              </span>
            </Checkbox>
          </Tooltip>
          {gran === "day" && metric === "rate" && (
            <Tooltip
              overlayStyle={{ maxWidth: 300 }}
              title="近 3 天抓挠频率的平滑趋势线（用来过滤单日偶发抖动）。如果这条橙线持续抬头，说明不是某一天偶尔挠得多，而是真的在持续加重；取消勾选可隐藏。"
            >
              <Checkbox checked={showEma} onChange={(e) => setShowEma(e.target.checked)} style={{ fontSize: 11 }}>
                <span style={{ color: showEma ? "#faad14" : "rgba(255,255,255,0.35)" }}>┄┄ 3天平滑</span>
              </Checkbox>
            </Tooltip>
          )}
          {metric === "rate" && (
            <Tooltip
              overlayStyle={{ maxWidth: 320 }}
              title={`尺子 ① · 健康群体基线（${POP_BASE} 次/h）：所有健康正常狗的平均抓挠频率，用来判断「跟正常狗比严不严重」，防止从头病到尾的狗把自己高频抓挠当成正常而漏报。`}
            >
              <Checkbox checked={showPop} onChange={(e) => setShowPop(e.target.checked)} style={{ fontSize: 11 }}>
                <span style={{ color: showPop ? "#13c2c2" : "rgba(255,255,255,0.35)" }}>┈ 群体基线({POP_BASE}/h)</span>
              </Checkbox>
            </Tooltip>
          )}
          {metric === "rate" && selfBase !== null && (
            <Tooltip
              overlayStyle={{ maxWidth: 320 }}
              title={`尺子 ② · ${dog} 自身基线（${selfBase.toFixed(2)} 次/h）：取它历史完整正常天（≥16h）抓挠频率的中位数（自动踢掉新项圈前 2 天适应期异常），用来判断「跟它自己平时比有没有变差或好转」。`}
            >
              <Checkbox checked={showSelf} onChange={(e) => setShowSelf(e.target.checked)} style={{ fontSize: 11 }}>
                <span style={{ color: showSelf ? "#b37feb" : "rgba(255,255,255,0.35)" }}>┈ 自身基线({selfBase.toFixed(2)}/h)</span>
              </Checkbox>
            </Tooltip>
          )}
        </Space>
      </div>

      {/* 悬停信息条：同时展示 实际次数 + 抓挠总时长 + 频率 + 佩戴时长 */}
      <div style={{ minHeight: 22, marginBottom: 4, fontSize: 12, color: "var(--sl-text)", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        {hovered ? (
          gran === "hour" && hourlyResp ? (() => {
            const hb = hourlyResp.hourly[hoverIdx ?? 0];
            return hb ? (
              <>
                <Tag color="blue" style={{ margin: 0 }}>{hovered.spanText}</Tag>
                <span>佩戴 <b>{hb.wear_min.toFixed(0)}分</b>（休息 {hb.rest_min.toFixed(0)}分 / 活动 {hb.active_min.toFixed(0)}分）</span>
                <span>实际抓挠 <b>{hb.scratch_count}次</b> / <b>{fmtDurCn(hb.scratch_dur_sec)}</b></span>
                {!hb.has_data && <Tag color="default" style={{ margin: 0 }}>该小时无数据</Tag>}
                <span style={{ color: "#69b1ff", fontSize: 11 }}>▶ 点击圆点核查当天视频</span>
              </>
            ) : null;
          })() : gran === "period" && hourlyResp ? (() => {
            const pb = hourlyResp.periods[hoverIdx ?? 0];
            return pb ? (
              <>
                <Tag color="blue" style={{ margin: 0 }}>{activeFocusDate} · {pb.label}</Tag>
                <span>佩戴 <b>{pb.wear_hours.toFixed(1)}h</b></span>
                <span>实际抓挠 <b>{pb.scratch_count}次</b>（占全天 <b>{pb.share_pct}%</b>）</span>
                <span>总时长 <b>{fmtDurCn(pb.scratch_dur_sec)}</b> ｜ 频率 <b>{pb.rate.toFixed(2)}次/h</b></span>
                <span style={{ color: "#69b1ff", fontSize: 11 }}>▶ 点击看该天视频</span>
              </>
            ) : null;
          })() : hovered.rawRow ? (
            <>
              <Tag color="blue" style={{ margin: 0 }}>{hovered.rawRow.date}</Tag>
              <span>佩戴 <b>{hovered.rawRow.wear_hours.toFixed(1)}h</b></span>
              <span>实际 <b>{hovered.events}次</b> / <b>{fmtDurCn(hovered.durSec)}</b></span>
              <span>频率 <b>{hovered.rawRow.scratch_per_h.toFixed(2)}次/h</b>（3天平滑 {hovered.rawRow.ema3_scratch_per_h.toFixed(2)}/h）</span>
              <span>预测 <TierTag v={hovered.rawRow.ml_tier} /></span>
              {hovered.rawRow.vet_grade && <Tag color="purple" style={{ margin: 0 }}>兽医:{hovered.rawRow.vet_grade}</Tag>}
              {hovered.rawRow.reason_summary && <span style={{ color: "var(--sl-text2)" }}>｜ {hovered.rawRow.reason_summary}</span>}
              {hovered.rawRow.top_features && hovered.rawRow.top_features.length > 0 && (
                <Space size={4} wrap>
                  {hovered.rawRow.top_features.slice(0, 4).map((f) => (
                    <Tag
                      key={f.key}
                      color={f.direction === "up" ? "red" : "green"}
                      style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px" }}
                    >
                      {f.label} {f.direction === "up" ? "偏高" : "正常"} {f.value_str}
                    </Tag>
                  ))}
                </Space>
              )}
            </>
          ) : (
            <>
              <Tag color="blue" style={{ margin: 0 }}>{hovered.spanText}</Tag>
              <span>有效 <b>{hovered.validDays}/{hovered.nDays}天</b>（佩戴 {hovered.wearHours.toFixed(0)}h）</span>
              <span>实际抓挠 <b>{hovered.events}次</b> ｜ 总时长 <b>{fmtDurCn(hovered.durSec)}</b>（{Math.round(hovered.durSec)}秒）</span>
              <span>{gran === "week" ? "周均" : "月均"} <b>{hovered.rate.toFixed(2)}次/h</b></span>
              <span style={{ color: "#52c41a" }}>S0:{hovered.s0}天</span>
              <span style={{ color: "#fa8c16" }}>S1:{hovered.s1}天</span>
              <span style={{ color: "#ff4d4f" }}>S2:{hovered.s2}天</span>
              <span style={{ color: "#69b1ff", fontSize: 11 }}>▶ 点圆点下钻到 {hovered.drillMonth} 每天</span>
            </>
          )
        ) : (
          <span style={{ color: "var(--sl-text3)", fontSize: 11 }}>
            {gran === "hour"
              ? `${activeFocusDate} 全天 24 小时逐时分布（紫底为夜间 00~06/22~23时）；全天合计 ${hourlyResp?.total_scratch_count ?? 0}次 / ${fmtDurCn(hourlyResp?.total_scratch_dur_sec ?? 0)}（佩戴 ${(hourlyResp?.total_wear_hours ?? 0).toFixed(1)}h）`
              : gran === "period"
                ? `${activeFocusDate} 凌晨 / 上午 / 下午 / 晚间 4 时段对比；全天合计 ${hourlyResp?.total_scratch_count ?? 0}次 / ${fmtDurCn(hourlyResp?.total_scratch_dur_sec ?? 0)}（佩戴 ${(hourlyResp?.total_wear_hours ?? 0).toFixed(1)}h）`
                : gran === "day"
                  ? "右上角可勾选只看想看的线；悬停看当天「实际次数 / 抓挠时长 / 频率」，点击圆点看当天视频"
                  : "右上角可勾选只看想看的线；可切「频率 / 实际次数 / 抓挠时长」，点击周/月圆点可下钻到该月每天视图"}
          </span>
        )}
      </div>

      {/* 分时段模式：4 张时段汇总卡片（凌晨/上午/下午/晚间） */}
      {gran === "period" && hourlyResp && hourlyResp.periods.length > 0 && (
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 8 }}>
          {hourlyResp.periods.map((p, idx) => (
            <div
              key={p.key}
              onMouseEnter={() => setHoverIdx(idx)}
              onMouseLeave={() => setHoverIdx((cur) => (cur === idx ? null : cur))}
              onClick={() => focusRow && onInspectCell?.(focusRow)}
              style={{
                flex: "1 1 180px",
                padding: "6px 12px",
                borderRadius: 6,
                background: hoverIdx === idx ? "rgba(22,119,255,0.18)" : (p.key === "dawn" || p.key === "evening" ? "rgba(114,46,209,0.10)" : "rgba(255,255,255,0.04)"),
                border: `1px solid ${hoverIdx === idx ? "#1677ff" : "rgba(255,255,255,0.1)"}`,
                cursor: "pointer",
                fontSize: 12,
                lineHeight: 1.5,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontWeight: 600, color: "var(--sl-text)" }}>{p.label}</span>
                <Tag color={p.share_pct >= 40 ? "red" : p.share_pct >= 25 ? "orange" : "default"} style={{ margin: 0, fontSize: 10 }}>
                  占比 {p.share_pct}%
                </Tag>
              </div>
              <div>
                <span style={{ color: "#69b1ff", fontWeight: 600 }}>{p.scratch_count}次</span>
                {" · "}
                <span style={{ color: "#faad14", fontWeight: 600 }}>{fmtDurCn(p.scratch_dur_sec)}</span>
                {" · "}
                <span style={{ color: "var(--sl-text2)" }}>{p.rate.toFixed(2)}次/h</span>
                <span style={{ color: "var(--sl-text3)", fontSize: 11 }}>（戴 {p.wear_hours.toFixed(1)}h）</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 按月模式额外展示一行直白的月度统计卡片（实际次数 + 抓挠时长 + 佩戴时长一目了然） */}
      {gran === "month" && buckets.length > 0 && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
          {buckets.map((b, idx) => (
            <div
              key={b.key}
              onMouseEnter={() => setHoverIdx(idx)}
              onMouseLeave={() => setHoverIdx((cur) => (cur === idx ? null : cur))}
              onClick={() => { setRange(b.drillMonth); setGran("day"); }}
              style={{
                padding: "5px 10px",
                borderRadius: 6,
                background: hoverIdx === idx ? "rgba(22,119,255,0.18)" : "rgba(255,255,255,0.04)",
                border: `1px solid ${hoverIdx === idx ? "#1677ff" : "rgba(255,255,255,0.1)"}`,
                cursor: "pointer",
                fontSize: 11,
                lineHeight: 1.5,
              }}
            >
              <div style={{ fontWeight: 600, color: "var(--sl-text)" }}>{b.label} <span style={{ color: "var(--sl-text3)", fontWeight: 400 }}>({b.validDays}天 · {b.wearHours.toFixed(0)}h)</span></div>
              <div>
                <span style={{ color: "#69b1ff", fontWeight: 600 }}>{b.events}次</span>
                {" · "}
                <span style={{ color: "#faad14", fontWeight: 600 }}>{fmtDurCn(b.durSec)}</span>
                {" · "}
                <span style={{ color: "var(--sl-text2)" }}>{b.rate.toFixed(2)}次/h</span>
              </div>
            </div>
          ))}
        </div>
      )}

      <div ref={wrapRef} style={{ width: "100%", overflowX: "auto", paddingBottom: 4 }}>
        <svg width={chartW} height={H} style={{ display: "block" }}>
          {/* 每小时模式：夜间底纹 (00~06时, 22~23时) */}
          {gran === "hour" && buckets.length === 24 && (
            <>
              <rect
                x={PL}
                y={PT}
                width={xOf(6) - PL}
                height={H - PT - PB}
                fill="rgba(114,46,209,0.09)"
              />
              <rect
                x={xOf(22)}
                y={PT}
                width={chartW - PR - xOf(22)}
                height={H - PT - PB}
                fill="rgba(114,46,209,0.09)"
              />
            </>
          )}
          {/* Y 轴网格 */}
          {[0, 0.25, 0.5, 0.75, 1].map((f) => {
            const y = PT + f * (H - PT - PB);
            const v = maxY * (1 - f);
            const yTxt = metric === "rate" ? v.toFixed(1) : metric === "count" ? `${Math.round(v)}` : (useMinutes ? `${v.toFixed(1)}分` : `${Math.round(v)}s`);
            return (
              <g key={f}>
                <line x1={PL} x2={chartW - PR} y1={y} y2={y} stroke="rgba(255,255,255,0.08)" />
                <text x={PL - 8} y={y + 4} textAnchor="end" fontSize={11} fill="rgba(255,255,255,0.5)">
                  {yTxt}
                </text>
              </g>
            );
          })}

          {/* 双基线参考线（仅频率模式 & 对应复选框勾选时显示） */}
          {metric === "rate" && showPop && POP_BASE <= maxY && (
            <g>
              <line
                x1={PL}
                x2={chartW - PR}
                y1={yOf(POP_BASE)}
                y2={yOf(POP_BASE)}
                stroke="#13c2c2"
                strokeWidth={1.2}
                strokeDasharray="3 4"
                opacity={0.78}
              />
              <text x={PL + 4} y={yOf(POP_BASE) - 4} fontSize={10} fill="#13c2c2" opacity={0.92}>
                群体健康基线 {POP_BASE}/h
              </text>
            </g>
          )}
          {metric === "rate" && showSelf && selfBase !== null && selfBase <= maxY && (
            <g>
              <line
                x1={PL}
                x2={chartW - PR}
                y1={yOf(selfBase)}
                y2={yOf(selfBase)}
                stroke="#b37feb"
                strokeWidth={1.2}
                strokeDasharray="6 4"
                opacity={0.82}
              />
              <text
                x={chartW - PR - 4}
                y={yOf(selfBase) - 4}
                textAnchor="end"
                fontSize={10}
                fill="#b37feb"
                opacity={0.95}
              >
                {dog}自身基线 {selfBase.toFixed(2)}/h
              </text>
            </g>
          )}

          {/* 护理/治疗干预竖线标记（仅按天模式显示） */}
          {gran === "day" && dogCareEvents.length > 0 && (() => {
            const idxByDate = new Map(buckets.map((b, i) => [b.key, i]));
            const byDate = new Map<string, SkinCareEvent[]>();
            for (const ev of dogCareEvents) {
              if (!idxByDate.has(ev.date)) continue;
              const arr = byDate.get(ev.date) ?? [];
              arr.push(ev);
              byDate.set(ev.date, arr);
            }
            return Array.from(byDate.entries()).map(([dstr, evs], gIdx) => {
              const idx = idxByDate.get(dstr)!;
              const cx = xOf(idx);
              const cm = CARE_CAT_META[evs[0].category] || CARE_CAT_META.other;
              const labelY = PT + 12 + (gIdx % 2) * 14;
              return (
                <g key={`care_${dstr}`}>
                  <line
                    x1={cx}
                    x2={cx}
                    y1={PT}
                    y2={H - PB}
                    stroke={cm.color}
                    strokeWidth={1.6}
                    strokeDasharray="4 3"
                    opacity={0.9}
                  />
                  <text
                    x={cx}
                    y={labelY}
                    textAnchor="middle"
                    fontSize={10}
                    fontWeight={600}
                    fill={cm.color}
                  >
                    {cm.emoji}{dstr.slice(5)} {cm.short}
                  </text>
                </g>
              );
            });
          })()}

          {/* 主折线（勾选 showRaw 时显示） */}
          {showRaw && rawSegments.map((pts, idx) => (
            <polyline key={idx} fill="none" stroke="#69b1ff" strokeWidth={gran === "day" ? 2 : 2.4} points={pts} />
          ))}
          {/* 按天模式下的 3天平滑虚线（勾选 showEma 时显示） */}
          {gran === "day" && metric === "rate" && showEma && emaPts && (
            <polyline fill="none" stroke="#faad14" strokeWidth={2} strokeDasharray="5 3" points={emaPts} />
          )}

          {/* 悬停竖向准星 */}
          {hoverIdx !== null && hoverIdx < buckets.length && (
            <line
              x1={xOf(hoverIdx)}
              x2={xOf(hoverIdx)}
              y1={PT}
              y2={H - PB}
              stroke="rgba(255,255,255,0.28)"
              strokeDasharray="3 3"
            />
          )}

          {/* 数据点 + 顶部数值（周/月模式直接显示数值）+ X 轴刻度 */}
          {buckets.map((b, i) => {
            const cx = xOf(i);
            const v = valOf(b);
            const isClipped = v > maxY;
            const cy = isClipped ? PT + 4 : yOf(v);
            const fill = HEAT_BG[b.tier] || "#1668dc";
            const isHov = hoverIdx === i;
            const isDisc = b.validDays === 0;
            const showDate = i % labelStep === 0 || i === buckets.length - 1;
            return (
              <g
                key={b.key}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => setHoverIdx(i)}
                onMouseLeave={() => setHoverIdx((cur) => (cur === i ? null : cur))}
                onClick={() => {
                  if (b.rawRow) {
                    onInspectCell?.(b.rawRow);
                  } else {
                    setRange(b.drillMonth);
                    setGran("day");
                  }
                }}
              >
                <rect x={cx - 18} y={PT} width={36} height={H - PT - PB} fill="transparent" />
                {showRaw && (
                  isClipped ? (
                    <>
                      <polygon
                        points={`${cx},${cy - 5} ${cx - 5},${cy + 4} ${cx + 5},${cy + 4}`}
                        fill={fill}
                        stroke="#fff"
                        strokeWidth={isHov ? 1.8 : 1}
                      />
                      <text x={cx} y={cy - 8} textAnchor="middle" fontSize={10} fontWeight={600} fill="#faad14">
                        ▲{fmtVal(v)}
                      </text>
                    </>
                  ) : (
                    <>
                      <circle
                        cx={cx}
                        cy={cy}
                        r={isHov ? 7 : gran === "day" ? (isDisc ? 3.5 : 5) : 6}
                        fill={fill}
                        opacity={isDisc ? 0.55 : 1}
                        stroke={isHov ? "#fff" : "#141414"}
                        strokeWidth={isHov ? 2 : 1.2}
                      />
                      {(gran === "week" || gran === "month" || gran === "period" || (gran === "hour" && v > 0)) && (
                        <text
                          x={cx}
                          y={cy - 10}
                          textAnchor="middle"
                          fontSize={11}
                          fontWeight={600}
                          fill={isHov ? "#fff" : "rgba(255,255,255,0.85)"}
                        >
                          {fmtVal(v)}
                        </text>
                      )}
                    </>
                  )
                )}
                {showDate && (
                  <text
                    x={cx}
                    y={H - 10}
                    textAnchor="middle"
                    fontSize={11}
                    fill={isHov ? "#fff" : "rgba(255,255,255,0.6)"}
                    fontWeight={isHov ? 600 : 400}
                  >
                    {b.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {careEffectStats.length > 0 && (
        <div
          style={{
            marginTop: 8,
            padding: "8px 10px",
            borderRadius: 6,
            background: "rgba(19, 194, 194, 0.07)",
            border: "1px solid rgba(19, 194, 194, 0.25)",
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600, color: "#5cdbd3", marginBottom: 6 }}>
            💊 {dog} 护理 / 治疗前后抓挠效果对比（干预前 3 个有效天 vs 干预后 3 个有效天）
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {careEffectStats.map(({ ev, beforeDays, afterDays, avgBefore, avgAfter, pct }) => {
              const cm = CARE_CAT_META[ev.category] || CARE_CAT_META.other;
              const deltaColor = pct === null ? "default" : pct <= -15 ? "green" : pct >= 15 ? "red" : "gold";
              const deltaText =
                avgAfter === null
                  ? "等待后续数据"
                  : pct === null
                    ? `后${afterDays}天 ${avgAfter.toFixed(2)}/h`
                    : pct <= -15
                      ? `${pct}% ↓ 明显下降`
                      : pct >= 15
                        ? `+${pct}% ↑ 上升`
                        : `${pct > 0 ? `+${pct}` : pct}% 持平`;
              return (
                <div
                  key={ev.id}
                  style={{
                    padding: "5px 10px",
                    borderRadius: 6,
                    background: "rgba(0,0,0,0.28)",
                    border: "1px solid var(--sl-subtle-border)",
                    fontSize: 12,
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <Tag color={cm.color} style={{ margin: 0, fontSize: 11 }}>{cm.emoji} {ev.date.slice(5)} {cm.label}</Tag>
                  <span style={{ color: "var(--sl-text)", fontWeight: 500 }}>{ev.title}</span>
                  <span style={{ color: "var(--sl-text2)", fontSize: 11 }}>
                    前{beforeDays}天 {avgBefore !== null ? `${avgBefore.toFixed(2)}次/h` : "-"} → 后{afterDays}天 {avgAfter !== null ? `${avgAfter.toFixed(2)}次/h` : "-"}
                  </span>
                  <Tag color={deltaColor} style={{ margin: 0, fontWeight: 600 }}>{deltaText}</Tag>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function upstreamOriginOf(
  src: string | undefined,
  snaps: BehaviorSnapshot[],
  fallbackName?: string,
): { kind: "edge" | "server" | "db"; label: string; color: string } {
  const s = String(src || "");
  if (s.startsWith("snap:")) {
    const sid = s.slice(5);
    const sn = snaps.find((x) => x.id === sid);
    const spec = sn?.behavior_spec || "";
    if (spec.startsWith("edge:")) {
      const tag = spec.slice(5).split("@")[0];
      return { kind: "edge", label: `端侧 ${tag}`, color: "#fa8c16" };
    }
    if (spec.startsWith("srv:")) {
      const tag = spec.slice(4).split("@")[0];
      return { kind: "server", label: `服务端 ${tag}`, color: "#1677ff" };
    }
  }
  const n = String(fallbackName || "");
  if (n.includes("端侧") || n.includes("#82")) return { kind: "edge", label: "端侧 IMU", color: "#fa8c16" };
  if (n.includes("服务端") || n.includes("#83")) return { kind: "server", label: "服务端 IMU", color: "#1677ff" };
  if (s === "human") return { kind: "db", label: "人工精标", color: "#13c2c2" };
  return { kind: "db", label: "库内历史", color: "#595959" };
}

const ALGO_BADGE: Record<string, { label: string; color: string; desc: string }> = {
  bhm_ord: { label: "BHM-Ord", color: "#722ed1", desc: "分层贝叶斯有序回归" },
  bhm_nb: { label: "BHM-NB", color: "#eb2f96", desc: "分层贝叶斯负二项计数" },
  xgb: { label: "XGBoost", color: "#13c2c2", desc: "正则化梯度提升树" },
  gbdt: { label: "GBDT", color: "#2f54eb", desc: "梯度提升决策树" },
  rf: { label: "RF", color: "#389e0d", desc: "随机森林" },
  logreg: { label: "LogReg", color: "#d48806", desc: "逻辑回归" },
  nb: { label: "NB", color: "#5b8c00", desc: "朴素贝叶斯" },
  pm_rule: { label: "PM规则", color: "#595959", desc: "PM 固定规则基线" },
};

function AlgoTag({ algo, compact = false }: { algo?: string; compact?: boolean }) {
  const key = String(algo || "").toLowerCase();
  const m = ALGO_BADGE[key] || { label: (algo || "ML").toUpperCase(), color: "#2f54eb", desc: algo || "" };
  return (
    <Tooltip title={m.desc}>
      <Tag
        color={m.color}
        style={{
          margin: 0,
          fontWeight: 700,
          fontSize: compact ? 10 : 11,
          lineHeight: compact ? "16px" : "18px",
          padding: compact ? "0 5px" : "0 6px",
        }}
      >
        {m.label}
      </Tag>
    </Tooltip>
  );
}

function UpstreamOriginTag({ src, snaps, name, compact = false }: { src?: string; snaps: BehaviorSnapshot[]; name?: string; compact?: boolean }) {
  const o = upstreamOriginOf(src, snaps, name);
  const tip =
    o.kind === "edge"
      ? "端侧板上模型（GR5515 项圈芯片真实口径）：4.8 KB int8 量化超轻量 CNN，直接对应烧录进项圈硬件的固件 C 代码；这里是在服务器上做逐位一致（bit-exact）模拟回放，结果与真实板子跑出来完全一样。"
      : o.kind === "server"
        ? "服务端高精度大模型（不能直接塞进项圈芯片）：参数量比端侧大几十倍，只能在云端/服务器运行（用于离线高精度分析、或作为端侧模型的精度上限对照）。"
        : o.label === "人工精标"
          ? "人工逐段审核确认的抓挠真值口径。"
          : "数据库历史默认 AI 抓挠统计口径。";
  return (
    <Tooltip overlayStyle={{ maxWidth: 340 }} title={tip}>
      <Tag
        color={o.color}
        style={{
          margin: 0,
          fontWeight: 700,
          fontSize: compact ? 10 : 11,
          lineHeight: compact ? "16px" : "18px",
          padding: compact ? "0 5px" : "0 6px",
          cursor: "help",
        }}
      >
        {o.label}
      </Tag>
    </Tooltip>
  );
}

function buildSourceOptions(snaps: BehaviorSnapshot[]) {
  const doneSnaps = snaps.filter((s) => s.status === "done" || s.extending);
  return [
    ...doneSnaps.map((s) => {
      const isEdge = s.behavior_spec.startsWith("edge:");
      const isSrv = s.behavior_spec.startsWith("srv:");
      const tagText = isEdge ? `端侧 ${s.behavior_spec.slice(5).split("@")[0]}` : isSrv ? `服务端 ${s.behavior_spec.slice(4).split("@")[0]}` : "快照";
      const tagColor = isEdge ? "#fa8c16" : isSrv ? "#1677ff" : "#595959";
      return {
        label: (
          <Space size={5}>
            <Tag color={tagColor} style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px", fontWeight: 700 }}>{tagText}</Tag>
            <span>{s.name} ({s.n_dogs}狗·{s.n_rows}天)</span>
            {s.status === "running" && s.extending && (
              <Tag color="processing" style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px" }}>续跑中</Tag>
            )}
            {s.status === "done" && (s.pending_days ?? 0) > 0 && (
              <Tag color="gold" style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px", fontWeight: 600 }}>+{s.pending_days}天可续</Tag>
            )}
          </Space>
        ),
        value: `snap:${s.id}`,
      };
    }),
    {
      label: (
        <Space size={5}>
          <Tag color="#595959" style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px", fontWeight: 700 }}>库内历史</Tag>
          <span>AI 预标 (skin_daily_stats)</span>
        </Space>
      ),
      value: "ai",
    },
    {
      label: (
        <Space size={5}>
          <Tag color="#13c2c2" style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px", fontWeight: 700 }}>人工精标</Tag>
          <span>skin_daily_stats</span>
        </Space>
      ),
      value: "human",
    },
  ];
}

function pickDefaultSource(snaps: BehaviorSnapshot[]): string {
  const done = snaps.filter((s) => s.status === "done");
  const pref = done.find((s) => s.behavior_spec.includes("train83")) || done[0];
  return pref ? `snap:${pref.id}` : "ai";
}

/* ============================================================================
 * Tab 1: 模型训练（训练集数据池 + 发起训练 + 训练记录）
 * ============================================================================ */

export function SkinModelTrainTab({ onModelChanged }: { onModelChanged?: () => void }) {
  const [source, setSource] = useState<string>("ai");
  const [snaps, setSnaps] = useState<BehaviorSnapshot[]>([]);
  const [upModels, setUpModels] = useState<UpstreamBehaviorModel[]>([]);
  const [pool, setPool] = useState<SkinPoolResp | null>(null);
  const [models, setModels] = useState<SkinSuiteModel[]>([]);
  const [loadingPool, setLoadingPool] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [training, setTraining] = useState(false);

  // Pool filters
  const TRAIN_PREFS_KEY = "smart-label:skin-suite-train-prefs";
  const savedTrainPrefs = useMemo(() => {
    try {
      const raw = window.localStorage.getItem(TRAIN_PREFS_KEY);
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }, []);
  const [dogFilter, setDogFilter] = useState<string>(() => (typeof savedTrainPrefs.dogFilter === "string" ? savedTrainPrefs.dogFilter : "__all__"));
  const [qtFilter, setQtFilter] = useState<string>(() => (typeof savedTrainPrefs.qtFilter === "string" ? savedTrainPrefs.qtFilter : "all"));
  const [sizeFilter, setSizeFilter] = useState<string>(() => (typeof savedTrainPrefs.sizeFilter === "string" ? savedTrainPrefs.sizeFilter : "__all__"));
  const [siteFilter, setSiteFilter] = useState<string>(() => (typeof savedTrainPrefs.siteFilter === "string" ? savedTrainPrefs.siteFilter : "__all__"));
  const [intakeFilter, setIntakeFilter] = useState<string>(() => (typeof savedTrainPrefs.intakeFilter === "string" ? savedTrainPrefs.intakeFilter : "__all__"));
  useEffect(() => {
    try {
      window.localStorage.setItem(
        TRAIN_PREFS_KEY,
        JSON.stringify({ dogFilter, qtFilter, sizeFilter, siteFilter, intakeFilter })
      );
    } catch {}
  }, [dogFilter, qtFilter, sizeFilter, siteFilter, intakeFilter]);

  // Train form
  const [name, setName] = useState("");
  const [algo, setAlgo] = useState("bhm_ord");
  const [labelSource, setLabelSource] = useState("vet_plus_proxy");
  const [qualityFilter, setQualityFilter] = useState("green_yellow");
  const [note, setNote] = useState("");
  const [editModal, setEditModal] = useState<{ id: string; note: string } | null>(null);
  const [chartModel, setChartModel] = useState<SkinSuiteModel | null>(null);

  // Snapshot modal
  const [snapModal, setSnapModal] = useState(false);
  const [snapName, setSnapName] = useState("");
  const [snapSpec, setSnapSpec] = useState("");
  const [snapFrom, setSnapFrom] = useState("2026-11-01");
  const [snapTo, setSnapTo] = useState("2026-11-29");
  const [trainHeatDog, setTrainHeatDog] = useState<string>("__all__");
  const [trainHeatOnlyTrain, setTrainHeatOnlyTrain] = useState<boolean>(true);
  const [creatingSnap, setCreatingSnap] = useState(false);

  const loadModels = async () => {
    setLoadingModels(true);
    try {
      setModels(await skinSuiteListModels());
    } finally {
      setLoadingModels(false);
    }
  };

  const loadPool = async (src: string) => {
    setLoadingPool(true);
    try {
      setPool(await skinSuitePool(src));
    } catch (e: unknown) {
      message.error(String(e));
    } finally {
      setLoadingPool(false);
    }
  };

  useEffect(() => {
    void loadModels();
    void skinSuiteListSnapshots().then((ss) => {
      setSnaps(ss);
      const def = pickDefaultSource(ss);
      setSource(def);
    });
    void skinSuiteUpstreamModels().then((ms) => {
      setUpModels(ms);
      if (ms.length > 0) {
        const pref = ms.find((m) => m.tag === "train83") || ms.find((m) => m.tag === "train82") || ms[0];
        setSnapSpec(pref.spec);
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    void loadPool(source);
  }, [source]);

  useEffect(() => {
    if (!snaps.some((s) => s.status === "running")) return;
    const t = setInterval(() => {
      void skinSuiteListSnapshots().then(setSnaps);
    }, 4000);
    return () => clearInterval(t);
  }, [snaps]);

  const dogStats = useMemo(() => {
    if (!pool) return [];
    const map = new Map<string, {
      dog_name: string; dog_breed: string; dog_size: string; dog_site: string; intake_skin_level: string; intake_skin_note: string;
      n_days: number; green: number; yellow: number; red: number;
      min_date: string; max_date: string; sum_wear: number; sum_ev: number;
      vet_s0: number; vet_s1: number; vet_s2: number; in_test: boolean;
    }>();
    for (const r of pool.rows) {
      let d = map.get(r.dog_name);
      if (!d) {
        d = {
          dog_name: r.dog_name,
          dog_breed: r.dog_breed || "未填",
          dog_size: r.dog_size || "未填",
          dog_site: r.dog_site || "未知场地",
          intake_skin_level: r.intake_skin_level || "未填",
          intake_skin_note: r.intake_skin_note || "",
          n_days: 0, green: 0, yellow: 0, red: 0,
          min_date: r.date, max_date: r.date, sum_wear: 0, sum_ev: 0,
          vet_s0: 0, vet_s1: 0, vet_s2: 0, in_test: r.in_test_set,
        };
        map.set(r.dog_name, d);
      }
      d.n_days += 1;
      if (r.quality_tier === "green") d.green += 1;
      else if (r.quality_tier === "yellow") d.yellow += 1;
      else d.red += 1;
      if (r.date < d.min_date) d.min_date = r.date;
      if (r.date > d.max_date) d.max_date = r.date;
      d.sum_wear += r.wear_hours;
      d.sum_ev += r.event_count;
      if (r.vet_grade === "S0") d.vet_s0 += 1;
      else if (r.vet_grade === "S1") d.vet_s1 += 1;
      else if (r.vet_grade === "S2") d.vet_s2 += 1;
    }
    return Array.from(map.values()).sort((a, b) => a.dog_name.localeCompare(b.dog_name));
  }, [pool]);

  const siteOpts = useMemo(() => Array.from(new Set(dogStats.map((d) => d.dog_site))), [dogStats]);
  const siteDogs = useMemo(
    () => (siteFilter === "__all__" ? dogStats : dogStats.filter((d) => d.dog_site === siteFilter)),
    [dogStats, siteFilter],
  );
  const sizeOpts = useMemo(() => Array.from(new Set(siteDogs.map((d) => d.dog_size))), [siteDogs]);
  const sizeDogs = useMemo(
    () => (sizeFilter === "__all__" ? siteDogs : siteDogs.filter((d) => d.dog_size === sizeFilter)),
    [siteDogs, sizeFilter],
  );
  const intakeOpts = useMemo(() => Array.from(new Set(sizeDogs.map((d) => d.intake_skin_level))), [sizeDogs]);

  const filteredDogStats = useMemo(
    () => (intakeFilter === "__all__" ? sizeDogs : sizeDogs.filter((d) => d.intake_skin_level === intakeFilter)),
    [sizeDogs, intakeFilter],
  );

  useEffect(() => {
    if (sizeFilter !== "__all__" && !sizeOpts.includes(sizeFilter)) setSizeFilter("__all__");
  }, [sizeFilter, sizeOpts]);
  useEffect(() => {
    if (intakeFilter !== "__all__" && !intakeOpts.includes(intakeFilter)) setIntakeFilter("__all__");
  }, [intakeFilter, intakeOpts]);
  useEffect(() => {
    if (dogFilter !== "__all__" && !filteredDogStats.some((d) => d.dog_name === dogFilter)) setDogFilter("__all__");
  }, [dogFilter, filteredDogStats]);

  const filteredRows = useMemo(() => {
    if (!pool) return [];
    const allowedDogs = new Set(filteredDogStats.map((d) => d.dog_name));
    const list = pool.rows.filter((r) => {
      if (!allowedDogs.has(r.dog_name)) return false;
      if (dogFilter !== "__all__" && r.dog_name !== dogFilter) return false;
      if (qtFilter !== "all" && r.quality_tier !== qtFilter) return false;
      return true;
    });
    return dogFilter !== "__all__" ? [...list].sort((a, b) => a.date.localeCompare(b.date)) : list;
  }, [pool, filteredDogStats, dogFilter, qtFilter]);

  const handleTrain = async () => {
    setTraining(true);
    try {
      const m = await skinSuiteTrain({
        name: name.trim() || undefined,
        source,
        input_mode: "imu_only",
        label_source: labelSource,
        quality_filter: qualityFilter,
        algo,
        note: note.trim(),
      });
      message.success(`训练完成：${m.name}（${m.n_samples} 天 / ${m.n_dogs} 狗）`);
      setName("");
      setNote("");
      await loadModels();
      onModelChanged?.();
    } catch (e: unknown) {
      message.error(`训练失败：${String(e)}`);
    } finally {
      setTraining(false);
    }
  };

  const handleCreateSnap = async () => {
    if (!snapSpec) return;
    setCreatingSnap(true);
    try {
      await skinSuiteCreateSnapshot({ name: snapName.trim(), behavior_spec: snapSpec, date_from: snapFrom.trim(), date_to: snapTo.trim() });
      message.success("行为模型快照已在后台启动，跑完后可在此下拉切换");
      setSnapModal(false);
      setSnapName("");
      setSnaps(await skinSuiteListSnapshots());
    } catch (e: unknown) {
      message.error(String(e));
    } finally {
      setCreatingSnap(false);
    }
  };

  const s = pool?.summary;
  const runningSnaps = snaps.filter((x) => x.status === "running");

  const modelCols: ColumnsType<SkinSuiteModel> = [
    {
      title: "模型名称",
      width: 220,
      render: (_, m) => (
        <Space direction="vertical" size={2}>
          <Space size={5} wrap>
            <UpstreamOriginTag src={m.upstream_source} snaps={snaps} name={m.name} />
            <Text strong>{m.name}</Text>
            {m.active && <Tag color="green" icon={<CheckCircleOutlined />}>生效</Tag>}
          </Space>
          <Text type="secondary" style={{ fontSize: 11 }}>{m.created_at}</Text>
        </Space>
      ),
    },
    {
      title: "算法",
      width: 100,
      render: (_, m) => <AlgoTag algo={m.algo} />,
    },
    {
      title: "训练集规模",
      width: 170,
      render: (_, m) => (
        <Space direction="vertical" size={0}>
          <Text style={{ fontSize: 12 }}>{m.n_samples} 天 · {m.n_dogs} 只狗</Text>
          <Text type="secondary" style={{ fontSize: 11 }}>{LABEL_SRC_TEXT[m.label_source] || m.label_source}</Text>
        </Space>
      ),
    },
    {
      title: (
        <Tooltip title="把狗分成 5 组轮流当「没见过的新狗」模拟考试：总准确率/F1/S2召回越高越好，S0误报（健康狗误报警）越低越好">
          <span>模拟考试成绩（跨狗验证） <QuestionCircleOutlined /></span>
        </Tooltip>
      ),
      width: 240,
      render: (_, m) => {
        const cv = m.cv_metrics;
        if (!cv) return <Text type="secondary">{m.cv_method}</Text>;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <MiniMetricBar label="准确率" value={cv.accuracy} />
            <MiniMetricBar label="S2召回" value={cv.s2_recall} />
            <MiniMetricBar label="S0误报" value={cv.s0_fp_rate} inverse />
          </div>
        );
      },
    },
    {
      title: "备注",
      width: 140,
      render: (_, m) => (
        <Space size={4}>
          <Tooltip title={m.note || "无"}><Text ellipsis style={{ maxWidth: 95, fontSize: 12 }}>{m.note || "-"}</Text></Tooltip>
          <Button type="link" size="small" icon={<EditOutlined />} onClick={() => setEditModal({ id: m.id, note: m.note || "" })} />
        </Space>
      ),
    },
    {
      title: "操作",
      width: 175,
      render: (_, m) => (
        <Space size={4}>
          <Button size="small" type="link" icon={<BarChartOutlined />} onClick={() => setChartModel(m)}>图表</Button>
          {!m.active && (
            <Button size="small" type="link" onClick={async () => { await skinSuiteActivate(m.id); message.success("已切换生效模型"); await loadModels(); onModelChanged?.(); }}>
              生效
            </Button>
          )}
          <Popconfirm title="删除该模型？" onConfirm={async () => { await skinSuiteDeleteModel(m.id); await loadModels(); onModelChanged?.(); }}>
            <Button size="small" type="link" danger icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const poolRowCols: ColumnsType<SkinPoolRow> = [
    { title: "日期", dataIndex: "date", width: 105 },
    { title: "狗", dataIndex: "dog_name", width: 95 },
    { title: "佩戴覆盖", width: 145, render: (_, r) => <WearBar hours={r.wear_hours} qt={r.quality_tier} /> },
    { title: "质量", dataIndex: "quality_tier", width: 95, render: (qt: string) => <Tag color={QUALITY_META[qt]?.color}>{QUALITY_META[qt]?.label}</Tag> },
    { title: "抓挠 / 频率", width: 130, render: (_, r) => `${r.event_count}次 · ${r.features.scratch_per_h.toFixed(2)}/h` },
    { title: "PM代理", dataIndex: "proxy_tier", width: 80, render: (v: string) => <TierTag v={v} /> },
    { title: "兽医真值", dataIndex: "vet_grade", width: 85, render: (v: string | null) => <TierTag v={v} /> },
  ];

  return (
    <Row gutter={[14, 14]} align="top">
      {/* 左：训练集数据池 */}
      <Col xs={24} xl={11}>
      <Card
        size="small"
        title="一、训练集数据池（自动排除测试狗与红灯断联天）"
        extra={
          <Space>
            <Button size="small" icon={<CameraOutlined />} onClick={() => setSnapModal(true)}>跑新行为快照</Button>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => loadPool(source)} loading={loadingPool}>刷新</Button>
          </Space>
        }
      >
        <Space direction="vertical" style={{ width: "100%" }} size={10}>
          <Space wrap size={6}>
            <Select size="small" style={{ width: 270 }} popupMatchSelectWidth={false} value={source} onChange={setSource} options={buildSourceOptions(snaps)} />
            <Select size="small" style={{ width: 92 }} value={sizeFilter} onChange={setSizeFilter} options={[{ label: "全部体型", value: "__all__" }, ...sizeOpts.map((v) => ({ label: `体型:${v}`, value: v }))]} />
            <Select size="small" style={{ width: 125 }} value={siteFilter} onChange={setSiteFilter} options={[{ label: "全部场地", value: "__all__" }, ...siteOpts.map((v) => ({ label: v, value: v }))]} />
            <Select size="small" style={{ width: 115 }} value={intakeFilter} onChange={setIntakeFilter} options={[{ label: "全部入库皮肤", value: "__all__" }, ...intakeOpts.map((v) => ({ label: `入库:${v}`, value: v }))]} />
            <Tag color="blue" style={{ margin: 0 }}>{filteredDogStats.length}/{s?.unique_dogs ?? 0}狗</Tag>
            <Tag color="green" style={{ margin: 0 }}>绿{s?.green_days ?? 0}</Tag>
            <Tag color="gold" style={{ margin: 0 }}>黄{s?.yellow_days ?? 0}</Tag>
            <Tag color="red" style={{ margin: 0 }}>红{s?.red_days ?? 0}</Tag>
          </Space>

          {runningSnaps.length > 0 && (
            <Alert
              type="info"
              message={
                <Space wrap>
                  {runningSnaps.map((sn) => (
                    <span key={sn.id}>
                      后台快照「{sn.name}」：{sn.done_samples}/{sn.total_samples}
                      <Progress percent={sn.total_samples ? Math.round((sn.done_samples / sn.total_samples) * 100) : 0} size="small" style={{ width: 100, display: "inline-block", marginLeft: 8 }} />
                    </span>
                  ))}
                </Space>
              }
            />
          )}

          <Table
            rowKey="dog_name"
            size="small"
            loading={loadingPool}
            pagination={false}
            scroll={{ x: 640 }}
            dataSource={filteredDogStats}
            columns={[
              {
                title: "狗名",
                dataIndex: "dog_name",
                width: 115,
                render: (dn: string, r) => (
                  <Space size={4}>
                    <Button type={dogFilter === dn ? "primary" : "link"} size="small" style={{ padding: "0 4px" }} onClick={() => setDogFilter(dogFilter === dn ? "__all__" : dn)}>
                      {dn}
                    </Button>
                    {r.in_test ? <Tag color="purple" style={{ margin: 0 }}>测</Tag> : <Tag color="green" style={{ margin: 0 }}>训</Tag>}
                  </Space>
                ),
              },
              { title: "品种", dataIndex: "dog_breed", width: 82, render: (v: string) => <Text style={{ fontSize: 12 }}>{v || "未填"}</Text> },
              { title: "体型", dataIndex: "dog_size", width: 52, render: (v: string) => <Tag style={{ margin: 0 }}>{v}</Tag> },
              { title: "场地", dataIndex: "dog_site", width: 105, render: (v: string) => <Text style={{ fontSize: 12 }}>{v.replace(/狗场$/, "").replace(/^公司/, "")}</Text> },
              {
                title: "入库",
                dataIndex: "intake_skin_level",
                width: 66,
                render: (v: string, r) => (
                  <Tooltip title={r.intake_skin_note || "无入库说明"}>
                    <Tag color={v === "正常" ? "green" : v === "轻度" ? "gold" : v === "中度" ? "orange" : v === "重度" ? "red" : "default"} style={{ margin: 0 }}>{v}</Tag>
                  </Tooltip>
                ),
              },
              { title: "天数(绿/黄/红)", width: 105, render: (_, r) => `${r.n_days} (${r.green}/${r.yellow}/${r.red})` },
              { title: "日均抓挠", width: 78, render: (_, r) => `${(r.sum_ev / Math.max(r.n_days, 1)).toFixed(1)}次` },
              {
                title: "兽医评级",
                width: 115,
                render: (_, r) =>
                  r.vet_s0 + r.vet_s1 + r.vet_s2 === 0 ? <Text type="secondary">无</Text> : (
                    <Space size={2}>
                      {r.vet_s0 > 0 && <Tag color="green" style={{ margin: 0 }}>S0:{r.vet_s0}</Tag>}
                      {r.vet_s1 > 0 && <Tag color="orange" style={{ margin: 0 }}>S1:{r.vet_s1}</Tag>}
                      {r.vet_s2 > 0 && <Tag color="red" style={{ margin: 0 }}>S2:{r.vet_s2}</Tag>}
                    </Space>
                  ),
              },
            ]}
          />

          <Collapse
            size="small"
            items={[{
              key: "detail",
              label: `展开查看训练集逐天明细（${dogFilter === "__all__" ? "全部狗" : `仅 ${dogFilter}`} · 共 ${filteredRows.length} 天）`,
              children: (
                <Space direction="vertical" style={{ width: "100%" }} size={8}>
                  <Space wrap>
                    <Select
                      size="small"
                      style={{ width: 130 }}
                      value={dogFilter}
                      onChange={setDogFilter}
                      options={[{ label: "全部狗", value: "__all__" }, ...filteredDogStats.map((d) => ({ label: `${d.dog_name} (${d.dog_size}·${d.intake_skin_level})`, value: d.dog_name }))]}
                    />
                    <Select
                      size="small"
                      style={{ width: 120 }}
                      value={qtFilter}
                      onChange={setQtFilter}
                      options={[
                        { label: "全部质量档", value: "all" },
                        { label: "仅绿灯 ≥16h", value: "green" },
                        { label: "仅黄灯 4-16h", value: "yellow" },
                        { label: "仅红灯 <4h", value: "red" },
                      ]}
                    />
                    {snaps.filter((x) => x.status === "done").map((sn) => (
                      <Tag key={sn.id} closable onClose={() => { void skinSuiteDeleteSnapshot(sn.id).then(() => skinSuiteListSnapshots().then(setSnaps)); }}>
                        快照: {sn.name}
                      </Tag>
                    ))}
                  </Space>
                  <Table rowKey="key" size="small" scroll={{ x: 640 }} dataSource={filteredRows} columns={poolRowCols} pagination={{ pageSize: 10 }} />
                </Space>
              ),
            }]}
          />
        </Space>
      </Card>
      </Col>

      {/* 右：发起训练 & 训练记录 */}
      <Col xs={24} xl={13}>
      <Card size="small" title={<Space><ThunderboltOutlined />二、发起训练 & 训练记录</Space>}>
        <Space direction="vertical" style={{ width: "100%" }} size={12}>
          <Row gutter={[8, 8]} align="bottom">
            <Col span={8}>
              <Text type="secondary" style={{ fontSize: 12 }}>模型名称</Text>
              <Input size="small" placeholder="如：11月#83-分层贝叶斯" value={name} onChange={(e) => setName(e.target.value)} />
            </Col>
            <Col span={8}>
              <Text type="secondary" style={{ fontSize: 12 }}>模型算法</Text>
              <Select
                size="small"
                style={{ width: "100%" }}
                popupMatchSelectWidth={false}
                value={algo}
                onChange={setAlgo}
                options={[
                  { label: <Space size={5}><AlgoTag algo="bhm_ord" compact /><span>分层贝叶斯有序 · 推荐</span></Space>, value: "bhm_ord" },
                  { label: <Space size={5}><AlgoTag algo="bhm_nb" compact /><span>分层贝叶斯负二项 · 零真值</span></Space>, value: "bhm_nb" },
                  { label: <Space size={5}><AlgoTag algo="xgb" compact /><span>正则化梯度提升</span></Space>, value: "xgb" },
                  { label: <Space size={5}><AlgoTag algo="gbdt" compact /><span>梯度提升树</span></Space>, value: "gbdt" },
                  { label: <Space size={5}><AlgoTag algo="rf" compact /><span>随机森林</span></Space>, value: "rf" },
                  { label: <Space size={5}><AlgoTag algo="logreg" compact /><span>逻辑回归</span></Space>, value: "logreg" },
                  { label: <Space size={5}><AlgoTag algo="nb" compact /><span>朴素贝叶斯</span></Space>, value: "nb" },
                ]}
              />
            </Col>
            <Col span={8}>
              <Text type="secondary" style={{ fontSize: 12 }}>监督标签来源</Text>
              <Select
                size="small"
                style={{ width: "100%" }}
                value={labelSource}
                onChange={setLabelSource}
                options={[
                  { label: "兽医真值优先 + 代理补齐", value: "vet_plus_proxy" },
                  { label: "AI特征→人工精标(抗误漏报)", value: "human_calibrated" },
                  { label: "PM规则代理(零真值)", value: "proxy_pm" },
                  { label: "仅兽医照片真值", value: "vet_only" },
                ]}
              />
            </Col>
            <Col span={8}>
              <Text type="secondary" style={{ fontSize: 12 }}>断联样本策略</Text>
              <Select
                size="small"
                style={{ width: "100%" }}
                value={qualityFilter}
                onChange={setQualityFilter}
                options={[
                  { label: "绿+黄加权", value: "green_yellow" },
                  { label: "仅绿灯 ≥16h", value: "green_only" },
                ]}
              />
            </Col>
            <Col span={10}>
              <Text type="secondary" style={{ fontSize: 12 }}>备注（可选）</Text>
              <Input size="small" placeholder="记录此次调参/特征说明" value={note} onChange={(e) => setNote(e.target.value)} />
            </Col>
            <Col span={6}>
              <Button size="small" type="primary" block icon={<ThunderboltOutlined />} loading={training} onClick={handleTrain}>
                开始训练
              </Button>
            </Col>
          </Row>

          <Table rowKey="id" size="small" scroll={{ x: 760 }} loading={loadingModels} dataSource={models} columns={modelCols} pagination={{ pageSize: 8 }} />
        </Space>
      </Card>
      </Col>

      <Modal open={!!editModal} title="修改模型备注" onCancel={() => setEditModal(null)} onOk={async () => {
        if (!editModal) return;
        await skinSuiteUpdateNote(editModal.id, editModal.note);
        setEditModal(null);
        await loadModels();
      }}>
        <Input.TextArea rows={3} value={editModal?.note ?? ""} onChange={(e) => setEditModal((p) => (p ? { ...p, note: e.target.value } : null))} />
      </Modal>

      <Modal open={!!chartModel} width={640} footer={null} title={`模型可视化诊断：${chartModel?.name ?? ""}`} onCancel={() => setChartModel(null)}>
        {chartModel && (
          <Space direction="vertical" style={{ width: "100%" }} size={16}>
            {chartModel.cv_metrics?.confusion_matrix && (
              <ConfusionMatrixHeatmap cm={chartModel.cv_metrics.confusion_matrix} />
            )}
            <div>
              <Text strong style={{ fontSize: 13 }}>特征权重排行（模型最看重哪些指标）</Text>
              <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                {(chartModel.feature_importances || []).slice(0, 8).map((f) => (
                  <div key={f.key} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                    <span style={{ width: 175, color: "var(--sl-text)" }}>{f.label}</span>
                    <div style={{ flex: 1, height: 10, background: "rgba(255,255,255,0.08)", borderRadius: 4, overflow: "hidden" }}>
                      <div style={{ width: `${Math.min(100, f.importance * 2.5)}%`, height: "100%", background: "#1677ff" }} />
                    </div>
                    <span style={{ width: 42, textAlign: "right", fontWeight: 600 }}>{f.importance}%</span>
                  </div>
                ))}
              </div>
            </div>
          </Space>
        )}
      </Modal>

      {/* 下：训练集全貌热力日历 */}
      {pool && pool.rows.length > 0 && (() => {
        const trainHeatRows: SkinDailyResultRow[] = pool.rows
          .filter((r) => (trainHeatOnlyTrain ? !(pool.summary.all_dogs.some((d) => d.in_test && (d.dog_name === r.dog_name || d.imu === r.imu))) : true))
          .filter((r) => (sizeFilter === "__all__" || (r.dog_size || "未填") === sizeFilter))
          .filter((r) => (siteFilter === "__all__" || (r.dog_site || "未知") === siteFilter))
          .filter((r) => (intakeFilter === "__all__" || (r.intake_skin_level || "未填") === intakeFilter))
          .map((r) => {
            const tier =
              r.quality_tier === "red"
                ? "断联跳过"
                : r.quality_tier === "yellow"
                  ? "数据不足"
                  : r.vet_grade || r.proxy_tier || "S0";
            return {
              dog_name: r.dog_name,
              imu: r.imu,
              dog_size: r.dog_size || "未填",
              dog_breed: r.dog_breed || "未填",
              dog_site: r.dog_site || "未知",
              intake_skin_level: r.intake_skin_level || "未填",
              intake_skin_note: r.intake_skin_note || "",
              date: r.date,
              wear_hours: r.wear_hours,
              quality_tier: r.quality_tier,
              event_count: r.event_count,
              scratch_per_h: r.features?.scratch_per_h ?? 0,
              pm_tier: r.proxy_tier || "S0",
              ml_tier: tier,
              ml_raw_tier: tier,
              vet_grade: r.vet_grade ?? null,
              proxy_tier: r.proxy_tier || "S0",
              confidence: 1,
              top_reasons: [],
              diff: false,
            } as unknown as SkinDailyResultRow;
          });
        const dogCnt = new Set(trainHeatRows.map((x) => x.dog_name)).size;
        return (
          <Col span={24}>
            <Card
              size="small"
              title={`三、${trainHeatOnlyTrain ? "训练集" : "全量数据池"}热力日历（${dogCnt} 只狗 · ${trainHeatRows.length} 天 · 优先显示兽医真值，无真值用代理档）`}
              extra={
                <Space size={8}>
                  <Button
                    size="small"
                    type={trainHeatOnlyTrain ? "primary" : "default"}
                    onClick={() => setTrainHeatOnlyTrain(true)}
                  >
                    仅看训练集
                  </Button>
                  <Button
                    size="small"
                    type={!trainHeatOnlyTrain ? "primary" : "default"}
                    onClick={() => setTrainHeatOnlyTrain(false)}
                  >
                    全部狗（含测试集）
                  </Button>
                </Space>
              }
            >
              <DailyHeatmapCalendar
                rows={trainHeatRows}
                selectedDog={trainHeatDog}
                onSelectDog={setTrainHeatDog}
              />
              {trainHeatDog !== "__all__" && (
                <DogScratchTrendSvg
                  dog={trainHeatDog}
                  rows={trainHeatRows}
                />
              )}
            </Card>
          </Col>
        );
      })()}

      <Modal open={snapModal} title="用指定行为模型生成日期快照（支持 #83 / #82 / 未来新模型）" onCancel={() => setSnapModal(false)} onOk={handleCreateSnap} confirmLoading={creatingSnap}>
        <Space direction="vertical" style={{ width: "100%" }} size={10}>
          <Input placeholder="快照名称（留空自动生成）" value={snapName} onChange={(e) => setSnapName(e.target.value)} />
          <Select
            showSearch
            optionFilterProp="searchText"
            style={{ width: "100%" }}
            value={snapSpec || undefined}
            onChange={setSnapSpec}
            options={upModels.map((m) => {
              const isEdge = m.spec.startsWith("edge:");
              return {
                value: m.spec,
                searchText: m.label,
                label: (
                  <Space size={5}>
                    <Tag color={isEdge ? "#fa8c16" : "#1677ff"} style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px", fontWeight: 700 }}>
                      {isEdge ? "端侧" : "服务端"}
                    </Tag>
                    <span>{m.label}</span>
                  </Space>
                ),
              };
            })}
          />
          <Row gutter={8}>
            <Col span={12}><Input value={snapFrom} onChange={(e) => setSnapFrom(e.target.value)} placeholder="开始 YYYY-MM-DD" /></Col>
            <Col span={12}><Input value={snapTo} onChange={(e) => setSnapTo(e.target.value)} placeholder="结束 YYYY-MM-DD" /></Col>
          </Row>
        </Space>
      </Modal>
    </Row>
  );
}

/* ============================================================================
 * Tab 2: 模型测试（测试集数据池 + 成绩对比 + 每只狗每天推理明细）
 * ============================================================================ */
export function SkinModelTestTab() {
  const [models, setModels] = useState<SkinSuiteModel[]>([]);
  const [testSets, setTestSets] = useState<SkinSuiteTestSet[]>([]);
  const [snaps, setSnaps] = useState<BehaviorSnapshot[]>([]);
  const [poolDogs, setPoolDogs] = useState<{ imu: string; dog_name: string; n_days: number }[]>([]);

  const TEST_PREFS_KEY = "smart-label:skin-suite-test-prefs";
  const savedTestPrefs = useMemo(() => {
    try {
      const raw = window.localStorage.getItem(TEST_PREFS_KEY);
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }, []);
  const prefsInitedRef = useRef(false);

  const [source, setSource] = useState<string>(() => (typeof savedTestPrefs.source === "string" ? savedTestPrefs.source : "ai"));
  const [testSetId, setTestSetId] = useState<string>(() => (typeof savedTestPrefs.testSetId === "string" ? savedTestPrefs.testSetId : "__all__"));
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>(() =>
    Array.isArray(savedTestPrefs.selectedModelIds) ? (savedTestPrefs.selectedModelIds as string[]) : []
  );
  const [dropPct, setDropPct] = useState<number>(() => (typeof savedTestPrefs.dropPct === "number" ? savedTestPrefs.dropPct : 25));
  const [noisePct, setNoisePct] = useState<number>(() => (typeof savedTestPrefs.noisePct === "number" ? savedTestPrefs.noisePct : 15));
  const [antiJitter, setAntiJitter] = useState<boolean>(() => (typeof savedTestPrefs.antiJitter === "boolean" ? savedTestPrefs.antiJitter : true));

  const [running, setRunning] = useState(false);
  const [evalRes, setEvalRes] = useState<SkinSuiteEvalResp | null>(null);

  // Live daily results (auto-loaded immediately!)
  const [detailModelId, setDetailModelId] = useState<string | undefined>(() =>
    typeof savedTestPrefs.detailModelId === "string" ? savedTestPrefs.detailModelId : undefined
  );
  const [dailyLoading, setDailyLoading] = useState(false);
  const [dailyData, setDailyData] = useState<SkinDailyResultsResp | null>(null);
  const [dogFilter, setDogFilter] = useState<string>(() => (typeof savedTestPrefs.dogFilter === "string" ? savedTestPrefs.dogFilter : "__all__"));
  const [sizeFilter, setSizeFilter] = useState<string>(() => (typeof savedTestPrefs.sizeFilter === "string" ? savedTestPrefs.sizeFilter : "__all__"));
  const [siteFilter, setSiteFilter] = useState<string>(() => (typeof savedTestPrefs.siteFilter === "string" ? savedTestPrefs.siteFilter : "__all__"));
  const [intakeFilter, setIntakeFilter] = useState<string>(() => (typeof savedTestPrefs.intakeFilter === "string" ? savedTestPrefs.intakeFilter : "__all__"));
  const [tierFilter, setTierFilter] = useState<string>(() => (typeof savedTestPrefs.tierFilter === "string" ? savedTestPrefs.tierFilter : "__all__"));
  const [onlyDiff, setOnlyDiff] = useState<boolean>(() => (typeof savedTestPrefs.onlyDiff === "boolean" ? savedTestPrefs.onlyDiff : false));

  useEffect(() => {
    if (!prefsInitedRef.current) return;
    try {
      window.localStorage.setItem(
        TEST_PREFS_KEY,
        JSON.stringify({
          source,
          testSetId,
          selectedModelIds,
          detailModelId,
          dropPct,
          noisePct,
          antiJitter,
          dogFilter,
          sizeFilter,
          siteFilter,
          intakeFilter,
          tierFilter,
          onlyDiff,
        })
      );
    } catch {}
  }, [source, testSetId, selectedModelIds, detailModelId, dropPct, noisePct, antiJitter, dogFilter, sizeFilter, siteFilter, intakeFilter, tierFilter, onlyDiff]);

  // Day scratch inspection & video verification modal
  const [inspectCell, setInspectCell] = useState<SkinDailyResultRow | null>(null);
  const [scratchLoading, setScratchLoading] = useState(false);
  const [scratchData, setScratchData] = useState<SkinDayScratchesResp | null>(null);
  const [scratchPeriod, setScratchPeriod] = useState<"all" | "night" | "morning" | "afternoon" | "evening">("all");
  const [scratchOnlySeg, setScratchOnlySeg] = useState<boolean>(false);
  const [scratchSegView, setScratchSegView] = useState<"model" | "db">("model");
  const [wsTask, setWsTask] = useState<Task | null>(null);
  const [wsLabels, setWsLabels] = useState<LabelDefinition[]>([]);
  const [featModalModel, setFeatModalModel] = useState<SkinSuiteModel | null>(null);
  const [directVideo, setDirectVideo] = useState<{
    title: string;
    url: string;
    segs: Array<{ start_sec: number; end_sec: number; duration_sec: number }>;
    activeIdx: number | null;
    loopSeg: boolean;
    rate: number;
  } | null>(null);

  const openDirectVideo = async (
    fileId: number,
    title: string,
    segs: Array<{ start_sec: number; end_sec: number; duration_sec: number }> = [],
    focusSeg?: { start_sec: number; end_sec: number },
  ) => {
    try {
      const resp = await skinSuiteMediaToken(fileId);
      let activeIdx: number | null = segs.length > 0 ? 0 : null;
      if (focusSeg && segs.length > 0) {
        const idx = segs.findIndex((x) => Math.abs(x.start_sec - focusSeg.start_sec) < 0.2 && Math.abs(x.end_sec - focusSeg.end_sec) < 0.2);
        if (idx >= 0) activeIdx = idx;
      }
      setDirectVideo({
        title,
        url: `/api/v1/media/${fileId}/stream?token=${encodeURIComponent(resp.token)}`,
        segs,
        activeIdx,
        loopSeg: activeIdx != null,
        rate: 2,
      });
    } catch (e: unknown) {
      message.error(`获取视频播放地址失败：${String(e)}`);
    }
  };

  const openDayScratches = async (cell: SkinDailyResultRow) => {
    setInspectCell(cell);
    setScratchData(null);
    setScratchPeriod("all");
    setScratchOnlySeg(false);
    setScratchSegView("model");
    setScratchLoading(true);
    try {
      setScratchData(await skinSuiteDayScratches(cell.dog_name, cell.date, source));
    } catch (e: unknown) {
      message.error(`加载当天抓挠明细失败：${String(e)}`);
    } finally {
      setScratchLoading(false);
    }
  };

  const [wsExtraSegs, setWsExtraSegs] = useState<Array<{ start_ms: number; end_ms: number; dur_s?: number }>>([]);
  const [wsSeekRange, setWsSeekRange] = useState<{ startMs: number; endMs: number } | null>(null);
  const wsLabelsCacheRef = useRef<Map<number, LabelDefinition[]>>(new Map());

  const openVideoTask = async (
    taskId: number,
    segs?: Array<{ start_sec: number; end_sec: number; duration_sec: number }>,
    jumpSeg?: { start_sec: number; end_sec: number }
  ) => {
    try {
      const t = await getTask(taskId);
      let lbs = wsLabelsCacheRef.current.get(t.project_id);
      if (!lbs) {
        lbs = await listLabels(t.project_id);
        wsLabelsCacheRef.current.set(t.project_id, lbs);
      }
      setWsLabels(lbs);
      const mapped = (segs ?? []).map((x) => ({
        start_ms: Math.round(x.start_sec * 1000),
        end_ms: Math.round(x.end_sec * 1000),
        dur_s: x.duration_sec,
      }));
      setWsExtraSegs(mapped);
      if (jumpSeg) {
        setWsSeekRange({ startMs: Math.round(jumpSeg.start_sec * 1000), endMs: Math.round(jumpSeg.end_sec * 1000) });
      } else if (mapped.length > 0) {
        setWsSeekRange({ startMs: mapped[0].start_ms, endMs: mapped[0].end_ms });
      } else {
        setWsSeekRange(null);
      }
      setWsTask(t);
    } catch (e: unknown) {
      message.error(`打开视频工作台失败：${String(e)}`);
    }
  };

  // Create test set modal
  const [tsModal, setTsModal] = useState(false);
  const [tsName, setTsName] = useState("");
  const [tsDogs, setTsDogs] = useState<string[]>([]);
  const [tsHealthy, setTsHealthy] = useState(false);
  const [tsNote, setTsNote] = useState("");
  const [extendingId, setExtendingId] = useState<string | null>(null);
  const prevRunningSnapRef = useRef<string | null>(null);
  const [careEvents, setCareEvents] = useState<SkinCareEvent[]>([]);
  const [heatRange, setHeatRange] = useState<[string, string] | null>(null);
  const authUser = useAuthStore((s) => s.userInfo);
  const [reportBusy, setReportBusy] = useState(false);
  const [reportModal, setReportModal] = useState(false);
  const [latestReport, setLatestReport] = useState<SkinPublishedReport | null>(null);

  const handleGenerateReport = async () => {
    setReportBusy(true);
    try {
      // 确保有最新一次多模型评测结果，且把当前主模型(detailModelId)一定纳入对比
      const baseIds = selectedModelIds.length > 0 ? selectedModelIds : models.slice(0, 2).map((m) => m.id);
      const activeIds = Array.from(new Set([...(detailModelId ? [detailModelId] : []), ...baseIds])).filter(Boolean);
      const hasDetailInEval = !detailModelId || (evalRes?.reports || []).some((r) => r.model_id === detailModelId);
      const curEval =
        evalRes && evalRes.source === source && (evalRes.test_set?.id || "__all__") === testSetId && hasDetailInEval
          ? evalRes
          : await skinSuiteEvaluate({
              model_ids: activeIds,
              source,
              test_set_id: testSetId === "__all__" ? null : testSetId,
              disconnect_drop_pct: dropPct,
              upstream_noise_pct: noisePct,
              anti_jitter: antiJitter,
            });
      setEvalRes(curEval);

      const pModel = (detailModelId && modelById.get(detailModelId)) || models.find((m) => m.active) || models[0] || null;
      const curTestSet = testSetId === "__all__" ? null : (testSets.find((t) => t.id === testSetId) ?? null);
      const reportDailyRows = curTestSet
        ? metaFilteredDaily.filter((r) => curTestSet.dog_imus.includes(r.dog_name) || curTestSet.dog_imus.includes(r.imu))
        : metaFilteredDaily;
      const srcLabel = curSnap ? curSnap.name : source === "ai" ? "库内历史 AI 预标" : source === "human" ? "人工精标" : source;
      const tsLabel = curTestSet ? curTestSet.name : `全部狗全量回放(${curEval.n_dogs}狗)`;
      const title = `皮肤评估测试报告 · ${pModel?.name || "多模型对比"} · ${tsLabel}`;
      const html = buildSkinReportHtml({
        title,
        reporter: authUser?.display_name || authUser?.username || "算法团队",
        sourceLabel: srcLabel,
        snapshot: curSnap,
        testSet: curTestSet,
        evalRes: curEval,
        primaryModel: pModel,
        models,
        dailyRows: reportDailyRows,
        allDailyRows: dailyData?.rows || metaFilteredDaily,
        allPoolDogs: poolDogs,
        allTestSets: testSets,
        careEvents,
        heatRange,
        antiJitter,
      });
      const pub = await skinSuitePublishReport({
        title,
        html,
        summary: `${srcLabel} | ${tsLabel} | ${curEval.n_rows}天`,
      });
      setLatestReport(pub);
      setReportModal(true);
      message.success("皮肤评估 Web 测试报告已生成，可直接复制链接分享！");
    } catch (e: unknown) {
      message.error(`生成测试报告失败：${String(e)}`);
    } finally {
      setReportBusy(false);
    }
  };
  const [careModal, setCareModal] = useState(false);
  const [careDate, setCareDate] = useState<string>(new Date().toISOString().slice(0, 10));
  const [careCat, setCareCat] = useState<CareEventCategory>("med_bath");
  const [careScope, setCareScope] = useState<"site" | "dog">("site");
  const [careSite, setCareSite] = useState<string>("佛山博朗旺");
  const [careDogs, setCareDogs] = useState<string[]>([]);
  const [careTitle, setCareTitle] = useState<string>("");
  const [careNote, setCareNote] = useState<string>("");
  const [careSaving, setCareSaving] = useState(false);

  const handleAddCare = async () => {
    if (!careDate.trim() || !careTitle.trim()) {
      message.warning("请填写日期和护理/治疗内容");
      return;
    }
    setCareSaving(true);
    try {
      await skinSuiteCreateCareEvent({
        date: careDate.trim(),
        category: careCat,
        title: careTitle.trim(),
        scope_type: careScope,
        site: careScope === "site" ? careSite : "",
        dogs: careScope === "dog" ? careDogs : [],
        note: careNote.trim(),
      });
      setCareEvents(await skinSuiteListCareEvents());
      setCareTitle("");
      setCareNote("");
      message.success("护理/治疗记录已添加，热力日历与曲线已同步标注");
    } catch (e: unknown) {
      message.error(`添加失败：${String(e)}`);
    } finally {
      setCareSaving(false);
    }
  };

  const handleDeleteCare = async (id: string) => {
    await skinSuiteDeleteCareEvent(id);
    setCareEvents(await skinSuiteListCareEvents());
    message.success("已删除");
  };

  const curSnap = useMemo(
    () => (source.startsWith("snap:") ? snaps.find((s) => s.id === source.slice(5)) ?? null : null),
    [source, snaps],
  );

  // 有快照正在增量续跑时每 3 秒自动轮询进度，跑完自动刷新热力日历
  useEffect(() => {
    const anyRunning = snaps.some((s) => s.status === "running");
    if (!anyRunning) return;
    const t = window.setInterval(() => {
      void skinSuiteListSnapshots().then(setSnaps).catch(() => {});
    }, 3000);
    return () => window.clearInterval(t);
  }, [snaps]);

  useEffect(() => {
    if (curSnap?.status === "running") {
      prevRunningSnapRef.current = curSnap.id;
    } else if (curSnap && curSnap.status === "done" && prevRunningSnapRef.current === curSnap.id) {
      prevRunningSnapRef.current = null;
      message.success(`快照已续上至 ${curSnap.date_to}，正在刷新热力日历...`);
      void loadDaily(source, detailModelId, antiJitter);
      void skinSuitePool(source).then((p) => setPoolDogs(p.summary.all_dogs)).catch(() => {});
    }
  }, [curSnap, source, detailModelId, antiJitter]);

  const handleExtendSnap = async (snap: BehaviorSnapshot) => {
    setExtendingId(snap.id);
    try {
      await skinSuiteExtendSnapshot(snap.id);
      message.info(`已开始增量续跑 ${snap.pending_from} ~ ${snap.pending_to}（仅补跑新增样本，不重跑历史）`);
      setSnaps(await skinSuiteListSnapshots());
    } catch (e: unknown) {
      message.error(`续跑失败：${String(e)}`);
    } finally {
      setExtendingId(null);
    }
  };

  useEffect(() => {
    void Promise.all([skinSuiteListModels(), skinSuiteListTestSets(), skinSuiteListSnapshots(), skinSuiteListCareEvents()])
      .then(([ms, tss, ss, ces]) => {
        setModels(ms);
        setTestSets(tss);
        setSnaps(ss);
        setCareEvents(ces || []);
        const savedTs = typeof savedTestPrefs.testSetId === "string" ? savedTestPrefs.testSetId : null;
        if (savedTs && (savedTs === "__all__" || tss.some((t) => t.id === savedTs))) {
          setTestSetId(savedTs);
        } else {
          const defTs = tss.find((t) => !t.is_healthy_control) || tss[0];
          if (defTs) setTestSetId(defTs.id);
        }
        const savedSrc = typeof savedTestPrefs.source === "string" ? savedTestPrefs.source : null;
        const validSrc = savedSrc && (savedSrc === "ai" || savedSrc === "human" || ss.some((s) => `snap:${s.id}` === savedSrc));
        setSource(validSrc ? savedSrc : pickDefaultSource(ss));
        if (ms.length > 0) {
          const act = ms.find((m) => m.active) || ms[0];
          const msSet = new Set(ms.map((m) => m.id));
          const savedSel = Array.isArray(savedTestPrefs.selectedModelIds)
            ? (savedTestPrefs.selectedModelIds as string[]).filter((id) => msSet.has(id))
            : [];
          setSelectedModelIds(savedSel.length > 0 ? savedSel : [act.id]);
          const savedDet = typeof savedTestPrefs.detailModelId === "string" ? savedTestPrefs.detailModelId : undefined;
          setDetailModelId(savedDet && msSet.has(savedDet) ? savedDet : act.id);
        }
        prefsInitedRef.current = true;
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    void skinSuitePool(source).then((p) => setPoolDogs(p.summary.all_dogs)).catch(() => {});
  }, [source]);

  // Auto-load daily predictions whenever source / detailModelId / antiJitter changes
  const loadDaily = async (src: string, mid: string | undefined, aj: boolean) => {
    setDailyLoading(true);
    try {
      setDailyData(await skinSuiteDailyResults({ source: src, model_id: mid, anti_jitter: aj }));
    } catch (e: unknown) {
      message.error(String(e));
    } finally {
      setDailyLoading(false);
    }
  };

  useEffect(() => {
    void loadDaily(source, detailModelId, antiJitter);
  }, [source, detailModelId, antiJitter]);

  const handleRunTest = async () => {
    setRunning(true);
    try {
      const res = await skinSuiteEvaluate({
        model_ids: selectedModelIds,
        source,
        test_set_id: testSetId === "__all__" ? null : testSetId,
        disconnect_drop_pct: dropPct,
        upstream_noise_pct: noisePct,
        anti_jitter: antiJitter,
      });
      setEvalRes(res);
      if (selectedModelIds.length > 0) setDetailModelId(selectedModelIds[0]);
      message.success(`测试完成：${res.n_rows} 天（${res.n_dogs} 只狗）`);
    } catch (e: unknown) {
      message.error(`测试失败：${String(e)}`);
    } finally {
      setRunning(false);
    }
  };

  const handleCreateTestSet = async () => {
    if (!tsName.trim() || tsDogs.length === 0) {
      message.warning("请填写测试集名称并选择至少 1 只狗");
      return;
    }
    await skinSuiteCreateTestSet({ name: tsName.trim(), dog_imus: tsDogs, is_healthy_control: tsHealthy, note: tsNote.trim() });
    message.success("测试集已创建（这些狗将自动排除出训练数据池）");
    setTsModal(false);
    setTsName("");
    setTsDogs([]);
    setTsHealthy(false);
    setTsNote("");
    setTestSets(await skinSuiteListTestSets());
  };

  const activeTestSet = testSets.find((t) => t.id === testSetId) || null;

  const baseDaily = useMemo(() => {
    if (!dailyData) return [];
    const allowDogs = activeTestSet ? new Set(activeTestSet.dog_imus) : null;
    return allowDogs
      ? dailyData.rows.filter((r) => allowDogs.has(r.dog_name) || allowDogs.has(r.imu))
      : dailyData.rows;
  }, [dailyData, activeTestSet]);

  const tSiteOpts = useMemo(() => Array.from(new Set(baseDaily.map((r) => r.dog_site || "未知场地"))), [baseDaily]);
  const siteScopedDaily = useMemo(
    () => (siteFilter === "__all__" ? baseDaily : baseDaily.filter((r) => (r.dog_site || "未知场地") === siteFilter)),
    [baseDaily, siteFilter],
  );
  const tSizeOpts = useMemo(() => Array.from(new Set(siteScopedDaily.map((r) => r.dog_size || "未填"))), [siteScopedDaily]);
  const sizeScopedDaily = useMemo(
    () => (sizeFilter === "__all__" ? siteScopedDaily : siteScopedDaily.filter((r) => (r.dog_size || "未填") === sizeFilter)),
    [siteScopedDaily, sizeFilter],
  );
  const tIntakeOpts = useMemo(() => Array.from(new Set(sizeScopedDaily.map((r) => r.intake_skin_level || "未填"))), [sizeScopedDaily]);

  const metaFilteredDaily = useMemo(
    () => (intakeFilter === "__all__" ? sizeScopedDaily : sizeScopedDaily.filter((r) => (r.intake_skin_level || "未填") === intakeFilter)),
    [sizeScopedDaily, intakeFilter],
  );

  const tDogOpts = useMemo(() => {
    const map = new Map<string, { size: string; intake: string }>();
    for (const r of metaFilteredDaily) {
      if (!map.has(r.dog_name)) {
        map.set(r.dog_name, { size: r.dog_size || "未填", intake: r.intake_skin_level || "未填" });
      }
    }
    return Array.from(map.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([dn, info]) => ({ label: `仅看 ${dn} (${info.size}·${info.intake})`, value: dn }));
  }, [metaFilteredDaily]);

  useEffect(() => {
    if (tSiteOpts.length > 0 && siteFilter !== "__all__" && !tSiteOpts.includes(siteFilter)) setSiteFilter("__all__");
  }, [siteFilter, tSiteOpts]);
  useEffect(() => {
    if (tSizeOpts.length > 0 && sizeFilter !== "__all__" && !tSizeOpts.includes(sizeFilter)) setSizeFilter("__all__");
  }, [sizeFilter, tSizeOpts]);
  useEffect(() => {
    if (tIntakeOpts.length > 0 && intakeFilter !== "__all__" && !tIntakeOpts.includes(intakeFilter)) setIntakeFilter("__all__");
  }, [intakeFilter, tIntakeOpts]);
  useEffect(() => {
    if (tDogOpts.length > 0 && dogFilter !== "__all__" && !tDogOpts.some((d) => d.value === dogFilter)) setDogFilter("__all__");
  }, [dogFilter, tDogOpts]);

  const filteredDaily = useMemo(() => {
    const list = metaFilteredDaily.filter((r) => {
      if (dogFilter !== "__all__" && r.dog_name !== dogFilter) return false;
      if (tierFilter !== "__all__" && r.ml_tier !== tierFilter) return false;
      if (onlyDiff && r.ml_tier === r.pm_tier) return false;
      return true;
    });
    return dogFilter !== "__all__" ? [...list].sort((a, b) => a.date.localeCompare(b.date)) : list;
  }, [metaFilteredDaily, dogFilter, tierFilter, onlyDiff]);

  const modelById = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const modelSelectOptions = useMemo(
    () =>
      models.map((m) => ({
        value: m.id,
        label: (
          <Space size={5}>
            <UpstreamOriginTag src={m.upstream_source} snaps={snaps} name={m.name} compact />
            <AlgoTag algo={m.algo} compact />
            <span>{m.name}</span>
          </Space>
        ),
      })),
    [models, snaps],
  );

  const reportCols: ColumnsType<SkinSuiteEvalReport> = [
    {
      title: "测试模型",
      width: 295,
      render: (_, r) => {
        const meta = modelById.get(r.model_id);
        return (
          <Space size={5} wrap>
            {r.model_id === "pm_rule" ? (
              <AlgoTag algo="pm_rule" />
            ) : (
              <>
                <UpstreamOriginTag src={meta?.upstream_source} snaps={snaps} name={r.name} />
                <AlgoTag algo={meta?.algo} />
              </>
            )}
            <Text strong>{r.name}</Text>
          </Space>
        );
      },
    },
    {
      title: (
        <Tooltip title="有效 = 正常出 S0/S1/S2 的天数；跳过 = 红灯(<4h)重度断联跳过；不足 = 黄灯(4~16h)未达预警线标数据不足">
          <span>有效/跳过/不足 <QuestionCircleOutlined /></span>
        </Tooltip>
      ),
      width: 135,
      render: (_, r) => (
        <Space size={4} style={{ fontSize: 12 }}>
          <Text strong>{r.n_valid}</Text>/
          <Text type="danger">{r.n_skipped_disconnect}</Text>/
          <Text type="warning">{r.n_insufficient_data}</Text>
        </Space>
      ),
    },
    {
      title: (
        <Tooltip title="有效天中判为 S1(轻度) 或 S2(重度) 需要提醒主人的比例；过高容易频繁打扰主人">
          <span>每日预警率 <QuestionCircleOutlined /></span>
        </Tooltip>
      ),
      dataIndex: "alert_rate_pct",
      width: 115,
      render: (v: number) => <MiniMetricBar label="" value={v} inverse />,
    },
    {
      title: (
        <Tooltip title="同一只狗相邻两天档位来回跳变的比例（如今天S2明天S0），越低说明输出越稳">
          <span>日间抖动率 <QuestionCircleOutlined /></span>
        </Tooltip>
      ),
      dataIndex: "jitter_rate_pct",
      width: 130,
      render: (v: number) => <MiniMetricBar label="越低越稳" value={v} inverse />,
    },
    {
      title: (
        <Tooltip title={`模拟 ${dropPct}% 随机蓝牙断联 + ±${noisePct}% 上游抓挠误/漏报后，模型结论保持不变的比例，越高越抗干扰`}>
          <span>压测一致率 <QuestionCircleOutlined /></span>
        </Tooltip>
      ),
      dataIndex: "disconnect_consistency_pct",
      width: 130,
      render: (v: number | null) => (v === null ? <Text type="secondary">未开启</Text> : <MiniMetricBar label="抗干扰" value={v} />),
    },
    {
      title: (
        <Tooltip title="仅当选择「健康对照组」测试集时显示：健康狗被误报警的天数，越接近 0 越好">
          <span>健康误报 <QuestionCircleOutlined /></span>
        </Tooltip>
      ),
      dataIndex: "healthy_fp_days",
      width: 95,
      render: (v: number | null) => (v === null ? <Text type="secondary">-</Text> : <Tag color={v === 0 ? "green" : "red"}>{v} 天</Tag>),
    },
    {
      title: (
        <Tooltip title="对照兽医照片评级（或人工精标）的真实成绩：准确率 Acc 与三档均衡分 F1 越高越好">
          <span>真值成绩（兽医/人工） <QuestionCircleOutlined /></span>
        </Tooltip>
      ),
      width: 230,
      render: (_, r) => {
        const g = r.gt_metrics;
        if (!g) return <Text type="secondary">无真值（纯回放）</Text>;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Tag color={g.label_type === "human" ? "cyan" : "purple"} style={{ margin: 0, fontSize: 10, lineHeight: "16px" }}>
                {g.label_type === "human" ? "人工" : "兽医"} n={g.n}
              </Tag>
            </div>
            <MiniMetricBar label="准确率" value={g.accuracy} />
            <MiniMetricBar label="F1分" value={g.macro_f1} />
          </div>
        );
      },
    },
    {
      title: "特征解释",
      width: 82,
      render: (_, r) => {
        const meta = modelById.get(r.model_id);
        if (!meta) return <Text type="secondary">-</Text>;
        return (
          <Button size="small" type="link" icon={<BarChartOutlined />} onClick={() => setFeatModalModel(meta)}>
            权重
          </Button>
        );
      },
    },
  ];

  const dailyCols: ColumnsType<SkinDailyResultRow> = [
    { title: "日期", dataIndex: "date", width: 100, sorter: (a, b) => a.date.localeCompare(b.date) },
    {
      title: "狗名",
      dataIndex: "dog_name",
      width: 90,
      render: (dn: string) => (
        <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setDogFilter(dogFilter === dn ? "__all__" : dn)}>
          {dn}
        </Button>
      ),
    },
    {
      title: "品种 / 体型 / 场地 / 入库",
      width: 220,
      render: (_, r) => {
        const v = r.intake_skin_level || "未填";
        const clr = v === "正常" ? "green" : v === "轻度" ? "gold" : v === "中度" ? "orange" : v === "重度" ? "red" : "default";
        return (
          <Space size={4}>
            <Text style={{ fontSize: 11 }}>{r.dog_breed || "未填"}</Text>
            <Tag style={{ margin: 0 }}>{r.dog_size || "未填"}</Tag>
            <Text type="secondary" style={{ fontSize: 11 }}>{(r.dog_site || "未知").replace(/狗场$/, "").replace(/^公司/, "")}</Text>
            <Tooltip title={r.intake_skin_note || "无入库说明"}>
              <Tag color={clr} style={{ margin: 0 }}>{v}</Tag>
            </Tooltip>
          </Space>
        );
      },
    },
    { title: "24h 覆盖", width: 140, render: (_, r) => <WearBar hours={r.wear_hours} qt={r.quality_tier} /> },
    {
      title: "抓挠 / 频率 / 3天平滑",
      width: 205,
      render: (_, r) => (
        <Space size={4}>
          <span>{r.event_count}次 · {r.scratch_per_h.toFixed(2)}/h · 均{r.ema3_scratch_per_h.toFixed(2)}</span>
          <Tooltip title="查看当天具体抓挠片段与视频核查">
            <Button type="link" size="small" style={{ padding: 0 }} icon={<PlayCircleOutlined />} onClick={() => void openDayScratches(r)} />
          </Tooltip>
        </Space>
      ),
    },
    {
      title: (
        <Tooltip title="Karimjee 2024 标准化犬类 3 轴加速度活力指标（ENMO, g）：M2=最活跃2分钟爆发力，M30=最活跃30分钟运动强度，M60=最活跃60分钟日常活力">
          <span>活力 (M2/M30/M60)</span>
        </Tooltip>
      ),
      width: 155,
      render: (_, r) =>
        r.m30_acc != null && r.m30_acc > 0 ? (
          <Tooltip title={`爆发 M2ACC: ${r.m2_acc?.toFixed(3)}g ｜ 运动 M30ACC: ${r.m30_acc.toFixed(3)}g ｜ 精力 M60ACC: ${r.m60_acc?.toFixed(3)}g`}>
            <span style={{ fontSize: 12, fontFamily: "monospace", color: "var(--sl-text2)" }}>
              {r.m2_acc?.toFixed(2)} / <b style={{ color: "var(--sl-text)" }}>{r.m30_acc.toFixed(2)}</b> / {r.m60_acc?.toFixed(2)}g
            </span>
          </Tooltip>
        ) : (
          <span style={{ color: "var(--sl-text3)", fontSize: 12 }}>—</span>
        ),
    },
    {
      title: "模型评估结果",
      width: 215,
      render: (_, r) => (
        <Space direction="vertical" size={2}>
          <Space size={5}>
            <TierTag v={r.ml_tier} />
            {r.lifecycle_stage && (
              <Tag
                color={r.lifecycle_stage.startsWith("适应期") ? "gold" : r.lifecycle_stage.startsWith("精准") ? "cyan" : "default"}
                style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 4px" }}
              >
                {r.lifecycle_stage}
              </Tag>
            )}
          </Space>
          {r.ml_proba && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              S0:{Math.round(r.ml_proba[0] * 100)}% S1:{Math.round(r.ml_proba[1] * 100)}% S2:{Math.round(r.ml_proba[2] * 100)}%
            </Text>
          )}
        </Space>
      ),
    },
    {
      title: (
        <Tooltip title="红标签「偏高」= 该指标高于正常水平，把结果往异常(S1/S2)推；绿标签「正常」= 处于安全低位，把结果往正常(S0)拉；悬停任意一行可看当天各维度影响占比">
          <span>判档原因 & 主导特征维度 <QuestionCircleOutlined /></span>
        </Tooltip>
      ),
      width: 365,
      render: (_, r) => {
        const feats = r.top_features || [];
        return (
          <Tooltip
            overlayStyle={{ maxWidth: 380 }}
            title={
              <div style={{ fontSize: 12 }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>判档说明</div>
                {(r.reasons && r.reasons.length > 0 ? r.reasons : [r.reason_summary || "-"]).map((line, i) => (
                  <div key={i}>• {line}</div>
                ))}
                {feats.length > 0 && (
                  <div style={{ marginTop: 8, paddingTop: 6, borderTop: "1px solid var(--sl-subtle-border)" }}>
                    <div style={{ fontWeight: 600, marginBottom: 2 }}>当天各维度影响（条越长话语权越大）</div>
                    <div style={{ fontSize: 11, color: "var(--sl-text2)", marginBottom: 5 }}>
                      红「偏高」= 推向异常(S1/S2) ｜ 绿「正常」= 拉向正常(S0)
                    </div>
                    {feats.map((f) => (
                      <div key={f.key} style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 3 }}>
                        <span style={{ width: 82, color: "var(--sl-text)" }}>{f.label}</span>
                        <div style={{ flex: 1, height: 6, background: "rgba(255,255,255,0.12)", borderRadius: 3, overflow: "hidden" }}>
                          <div style={{ width: `${f.pct}%`, height: "100%", background: f.direction === "up" ? "#ff7875" : "#52c41a" }} />
                        </div>
                        <span style={{ width: 78, textAlign: "right", fontSize: 11, color: f.direction === "up" ? "#ff7875" : "#73d13d" }}>
                          {f.direction === "up" ? "偏高" : "正常"} {f.value_str}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            }
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <Text style={{ fontSize: 12 }} ellipsis={{ tooltip: false }}>
                {r.reason_summary || "-"}
              </Text>
              {feats.length > 0 && (
                <Space size={[4, 2]} wrap>
                  {feats.slice(0, 3).map((f) => (
                    <Tag
                      key={f.key}
                      color={f.direction === "up" ? "volcano" : "green"}
                      style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 4px" }}
                    >
                      {f.direction === "up" ? "偏高" : "正常"}·{f.label} {f.value_str}
                    </Tag>
                  ))}
                </Space>
              )}
            </div>
          </Tooltip>
        );
      },
    },
    { title: "PM 规则", dataIndex: "pm_tier", width: 85, render: (v: string) => <TierTag v={v} /> },
    { title: "兽医真值", dataIndex: "vet_grade", width: 85, render: (v: string | null) => <TierTag v={v} /> },
  ];

  const tc = useMemo(() => {
    const out = { S0: 0, S1: 0, S2: 0, "数据不足": 0, "断联跳过": 0 };
    for (const r of filteredDaily) {
      if (r.ml_tier in out) out[r.ml_tier as keyof typeof out] += 1;
    }
    return out;
  }, [filteredDaily]);
  return (
    <Space direction="vertical" style={{ width: "100%" }} size={12}>
      {/* 1. 测试集数据池 & 发起多模型测试 */}
      <Card
        size="small"
        title={<Space><ExperimentOutlined />一、测试集数据池 & 多模型对比测试</Space>}
        extra={
          <Space>
            <Tooltip title="开启后，单天偶发波动不会立刻变档，需连续两天确认才切换，减少今天报S2明天变S0的来回抖动">
              <Checkbox checked={antiJitter} onChange={(e) => setAntiJitter(e.target.checked)}>
                防单日抖动 <QuestionCircleOutlined style={{ fontSize: 12, color: "var(--sl-text3)" }} />
              </Checkbox>
            </Tooltip>
            <Button size="small" icon={<PlusOutlined />} onClick={() => setTsModal(true)}>新建锁定测试集</Button>
            <Tooltip title="打开本平台免登录「皮肤评估 16 维特征与判断逻辑」Web 说明页（可直接复制链接发给产品经理）">
              <Button
                size="small"
                onClick={() => {
                  const url = `${window.location.origin}/skin-features.html`;
                  window.open(url, "_blank", "noopener");
                }}
              >
                📖 特征说明 (Web分享)
              </Button>
            </Tooltip>
            <Tooltip title="生成免登录只读 Web 测试报告链接，发给同事即可直达查看模型准确率、混淆矩阵、测试集明细与热力日历">
              <Button size="small" type="primary" ghost icon={<ShareAltOutlined />} loading={reportBusy} onClick={() => void handleGenerateReport()}>
                生成 Web 测试报告
              </Button>
            </Tooltip>
          </Space>
        }
      >
        <Row gutter={[10, 8]} align="bottom">
          <Col span={5}>
            <Text type="secondary" style={{ fontSize: 12 }}>测试集数据池（按狗锁死防泄漏）</Text>
            <Space.Compact style={{ width: "100%" }}>
              <Select
                style={{ width: "100%" }}
                value={testSetId}
                onChange={setTestSetId}
                options={[
                  { label: "全部狗（全量回放）", value: "__all__" },
                  ...testSets.map((t) => ({ label: `${t.name} (${t.dog_imus.length}狗${t.is_healthy_control ? "·健康对照" : ""})`, value: t.id })),
                ]}
              />
              {testSetId !== "__all__" && (
                <Popconfirm title="删除测试集？" onConfirm={async () => { await skinSuiteDeleteTestSet(testSetId); setTestSetId("__all__"); setTestSets(await skinSuiteListTestSets()); }}>
                  <Button danger icon={<DeleteOutlined />} />
                </Popconfirm>
              )}
            </Space.Compact>
          </Col>
          <Col span={6}>
            <Text type="secondary" style={{ fontSize: 12 }}>待对比模型（自动带 PM 规则基线）</Text>
            <Select
              mode="multiple"
              maxTagCount="responsive"
              maxTagPlaceholder={(omitted) => `+${omitted.length}个模型`}
              popupMatchSelectWidth={false}
              style={{ width: "100%" }}
              value={selectedModelIds}
              onChange={setSelectedModelIds}
              options={modelSelectOptions}
            />
          </Col>
          <Col span={5}>
            <Text type="secondary" style={{ fontSize: 12 }}>测试数据源（#83 / #82 快照）</Text>
            <Select style={{ width: "100%" }} popupMatchSelectWidth={false} value={source} onChange={setSource} options={buildSourceOptions(snaps)} />
          </Col>
          <Col span={3}>
            <Tooltip title="模拟蓝牙随机断联（随机丢掉 25% 或 50% 的佩戴时段），看模型在数据残缺时判断结果还能不能保持一致（对应下方「压测一致率」）">
              <Text type="secondary" style={{ fontSize: 12, cursor: "help" }}>
                断联压测 <QuestionCircleOutlined />
              </Text>
            </Tooltip>
            <Select style={{ width: "100%" }} value={dropPct} onChange={setDropPct} options={[{ label: "0%（关闭）", value: 0 }, { label: "25%丢包", value: 25 }, { label: "50%丢包", value: 50 }]} />
          </Col>
          <Col span={2}>
            <Tooltip title="模拟上游行为模型识别不准（随机多报或漏报 ±15% / ±25% 的抓挠次数），看皮肤模型抗误报、漏报的稳健度">
              <Text type="secondary" style={{ fontSize: 12, cursor: "help" }}>
                抓挠噪声 <QuestionCircleOutlined />
              </Text>
            </Tooltip>
            <Select style={{ width: "100%" }} value={noisePct} onChange={setNoisePct} options={[{ label: "0%（关闭）", value: 0 }, { label: "±15%", value: 15 }, { label: "±25%", value: 25 }]} />
          </Col>
          <Col span={3}>
            <Button type="primary" block icon={<SafetyCertificateOutlined />} loading={running} onClick={handleRunTest}>运行对比</Button>
          </Col>
        </Row>

        {curSnap && curSnap.status === "running" && (
          <div
            style={{
              marginTop: 10,
              padding: "8px 12px",
              borderRadius: 6,
              background: "rgba(22, 119, 255, 0.12)",
              border: "1px solid rgba(22, 119, 255, 0.35)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <Space size={8}>
              <Spin size="small" />
              <Text style={{ fontSize: 12 }}>
                正在增量续跑 <b>{curSnap.ext_from || curSnap.date_from} ~ {curSnap.ext_to || curSnap.date_to}</b>（仅补跑新日期样本，已完成{" "}
                <b>{curSnap.done_samples}</b> / {curSnap.total_samples || "?"} 条）… 完成后热力日历自动刷新
              </Text>
            </Space>
            <div style={{ width: 220 }}>
              <Progress
                size="small"
                status="active"
                percent={curSnap.total_samples > 0 ? Math.min(99, Math.round((curSnap.done_samples / curSnap.total_samples) * 100)) : 5}
              />
            </div>
          </div>
        )}

        {curSnap && curSnap.status === "done" && (curSnap.pending_days ?? 0) > 0 && (
          <div
            style={{
              marginTop: 10,
              padding: "8px 12px",
              borderRadius: 6,
              background: "rgba(250, 173, 20, 0.12)",
              border: "1px solid rgba(250, 173, 20, 0.42)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <Space size={8} wrap>
              <Tag color="gold" style={{ margin: 0, fontWeight: 600 }}>检测到新数据</Tag>
              <Text style={{ fontSize: 12 }}>
                当前快照截止到 <b>{curSnap.date_to}</b>，库内已有{" "}
                <b>{curSnap.pending_from} ~ {curSnap.pending_to}</b> 共 <b>{curSnap.pending_days} 天</b>（
                {(curSnap.pending_samples ?? 0).toLocaleString()} 条 IMU 样本）尚未纳入。
              </Text>
              {curSnap.error && <Text type="danger" style={{ fontSize: 12 }}>上次提示：{curSnap.error}</Text>}
            </Space>
            <Button
              size="small"
              type="primary"
              icon={<ThunderboltOutlined />}
              loading={extendingId === curSnap.id}
              onClick={() => void handleExtendSnap(curSnap)}
            >
              一键续上到 {curSnap.pending_to}
            </Button>
          </div>
        )}

        {evalRes && (
          <div style={{ marginTop: 12 }}>
            <Table rowKey="model_id" size="small" scroll={{ x: 960 }} pagination={false} dataSource={evalRes.reports} columns={reportCols} />
          </div>
        )}
      </Card>

      {/* 2. 每只狗 × 每一天模型推理结果（默认自动加载） */}
      <Card
        size="small"
        title={
          <Space size={6} wrap>
            <span>二、每只狗 × 每一天推理结果</span>
            {detailModelId && modelById.get(detailModelId) && (
              <>
                <UpstreamOriginTag
                  src={modelById.get(detailModelId)?.upstream_source}
                  snaps={snaps}
                  name={modelById.get(detailModelId)?.name}
                />
                <AlgoTag algo={modelById.get(detailModelId)?.algo} />
                {(modelById.get(detailModelId)?.name?.includes("双基线") ||
                  (modelById.get(detailModelId)?.feature_importances || []).some((f) => f.key === "rel_pop_ratio")) && (
                  <Tooltip
                    overlayStyle={{ maxWidth: 360 }}
                    title={
                      <div style={{ fontSize: 12, lineHeight: 1.6 }}>
                        <div style={{ fontWeight: 600, marginBottom: 4 }}>什么是「双基线」？（同时用两把尺子量）</div>
                        <div>• <b>尺子 ① 健康群体基线</b>（跟正常狗平均比）：专抓“一戴上就已经生病”的狗，不会被病狗自身高频污染；</div>
                        <div>• <b>尺子 ② 个人自身基线</b>（跟它自己近30天中位数比）：专抓“原本安静的狗突然变差”以及“病狗治疗后有没有好转”。</div>
                      </div>
                    }
                  >
                    <Tag color="cyan" style={{ margin: 0, cursor: "help", fontWeight: 600 }}>
                      双基线 <QuestionCircleOutlined />
                    </Tag>
                  </Tooltip>
                )}
              </>
            )}
          </Space>
        }
        extra={
          <Space wrap size={6}>
            <Select
              size="small"
              style={{ width: 310 }}
              popupMatchSelectWidth={false}
              value={detailModelId}
              onChange={setDetailModelId}
              options={modelSelectOptions}
            />
            <Select size="small" style={{ width: 135 }} value={siteFilter} onChange={setSiteFilter} options={[{ label: "全部场地", value: "__all__" }, ...tSiteOpts.map((v) => ({ label: v, value: v }))]} />
            <Select size="small" style={{ width: 95 }} value={sizeFilter} onChange={setSizeFilter} options={[{ label: "全部体型", value: "__all__" }, ...tSizeOpts.map((v) => ({ label: `体型:${v}`, value: v }))]} />
            <Select size="small" style={{ width: 120 }} value={intakeFilter} onChange={setIntakeFilter} options={[{ label: "全部入库皮肤", value: "__all__" }, ...tIntakeOpts.map((v) => ({ label: `入库:${v}`, value: v }))]} />
            <Select
              size="small"
              style={{ width: 130 }}
              popupMatchSelectWidth={false}
              value={dogFilter}
              onChange={setDogFilter}
              options={[{ label: `全部狗 (${tDogOpts.length})`, value: "__all__" }, ...tDogOpts]}
            />
            <Select
              size="small"
              style={{ width: 105 }}
              value={tierFilter}
              onChange={setTierFilter}
              options={[
                { label: "全部档位", value: "__all__" },
                { label: "S0 正常", value: "S0" },
                { label: "S1 轻度", value: "S1" },
                { label: "S2 重度", value: "S2" },
                { label: "数据不足", value: "数据不足" },
                { label: "断联跳过", value: "断联跳过" },
              ]}
            />
            <Checkbox checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)}>只看分歧</Checkbox>
            <Button size="small" onClick={() => setCareModal(true)}>
              💊 护理/治疗记录{careEvents.length > 0 ? ` (${careEvents.length})` : ""}
            </Button>
          </Space>
        }
      >
        <Row gutter={10} style={{ marginBottom: 12 }}>
          <Col span={4}><Statistic title="评估狗×天" value={filteredDaily.length} /></Col>
          <Col span={5}><Statistic title="S0 正常" value={tc?.S0 ?? 0} valueStyle={{ color: "#52c41a" }} /></Col>
          <Col span={5}><Statistic title="S1 轻度" value={tc?.S1 ?? 0} valueStyle={{ color: "#fa8c16" }} /></Col>
          <Col span={5}><Statistic title="S2 重度" value={tc?.S2 ?? 0} valueStyle={{ color: "#ff4d4f" }} /></Col>
          <Col span={5}><Statistic title="断联/不足" value={(tc?.["断联跳过"] ?? 0) + (tc?.["数据不足"] ?? 0)} /></Col>
        </Row>
        {detailModelId && modelById.get(detailModelId)?.feature_importances && (modelById.get(detailModelId)?.feature_importances?.length ?? 0) > 0 && (
          <div style={{ marginBottom: 12, padding: "8px 12px", background: "var(--sl-subtle-bg)", borderRadius: 6, border: "1px solid rgba(255,255,255,0.08)", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <Space size={[6, 4]} wrap>
              <Text strong style={{ fontSize: 12 }}>当前模型最看重的特征维度：</Text>
              {(modelById.get(detailModelId)?.feature_importances || []).filter((f) => f.importance > 0).slice(0, 6).map((f, idx) => (
                <Tag key={f.key} color={idx < 2 ? "blue" : "default"} style={{ margin: 0, fontSize: 11 }}>
                  {f.label.replace(/\(.*?\)/g, "")} <b>{f.importance}%</b>
                </Tag>
              ))}
            </Space>
            <Button size="small" type="link" icon={<BarChartOutlined />} onClick={() => setFeatModalModel(modelById.get(detailModelId) || null)}>
              查看完整权重与混淆矩阵
            </Button>
          </div>
        )}
        {dailyData && (
          <DailyHeatmapCalendar
            rows={metaFilteredDaily}
            selectedDog={dogFilter}
            onSelectDog={setDogFilter}
            onInspectCell={(c) => void openDayScratches(c)}
            careEvents={careEvents}
            customRange={heatRange}
            onCustomRangeChange={setHeatRange}
          />
        )}
        {dailyData && dogFilter !== "__all__" && (
          <DogScratchTrendSvg
            dog={dogFilter}
            rows={metaFilteredDaily}
            onInspectCell={(c) => void openDayScratches(c)}
            careEvents={careEvents}
            customRange={heatRange}
          />
        )}
        <Collapse
          size="small"
          style={{ marginTop: 6 }}
          items={[
            {
              key: "daily_detail_table",
              label: (
                <Space size={8}>
                  <Text strong style={{ fontSize: 12 }}>逐日推理明细表（共 {filteredDaily.length} 条）</Text>
                  <Text type="secondary" style={{ fontSize: 11 }}>点击展开查看每天佩戴覆盖、判档原因、主导特征与兽医真值对比</Text>
                </Space>
              ),
              children: (
                <Table
                  rowKey="key"
                  size="small"
                  loading={dailyLoading}
                  dataSource={filteredDaily}
                  columns={dailyCols}
                  pagination={{ pageSize: 15, showSizeChanger: true }}
                />
              ),
            },
          ]}
        />
      </Card>

      <Modal open={tsModal} title="新建按狗锁定测试集（严防泄漏进训练集）" onCancel={() => setTsModal(false)} onOk={handleCreateTestSet}>
        <Space direction="vertical" style={{ width: "100%" }} size={10}>
          <Input placeholder="测试集名称（如：健康对照组 / 留出测试集）" value={tsName} onChange={(e) => setTsName(e.target.value)} />
          <Select mode="multiple" style={{ width: "100%" }} placeholder="选择要锁定的狗" value={tsDogs} onChange={setTsDogs} options={poolDogs.map((d) => ({ label: `${d.dog_name} · ${d.n_days}天`, value: d.imu }))} />
          <Checkbox checked={tsHealthy} onChange={(e) => setTsHealthy(e.target.checked)}>标记为「健康对照组」（专测正常狗误报天数）</Checkbox>
          <Input.TextArea rows={2} placeholder="备注（可选）" value={tsNote} onChange={(e) => setTsNote(e.target.value)} />
        </Space>
      </Modal>

      <Modal
        open={careModal}
        width={780}
        footer={null}
        title="💊 护理 / 治疗干预记录（自动标注到热力日历 & 单狗曲线，对比干预前后抓挠变化）"
        onCancel={() => setCareModal(false)}
      >
        <Space direction="vertical" style={{ width: "100%" }} size={12}>
          <Card size="small" title="新增一条护理 / 治疗记录">
            <Row gutter={[8, 8]}>
              <Col span={6}>
                <Text type="secondary" style={{ fontSize: 12 }}>日期 (YYYY-MM-DD)</Text>
                <Input size="small" value={careDate} onChange={(e) => setCareDate(e.target.value)} placeholder="2026-12-03" />
              </Col>
              <Col span={6}>
                <Text type="secondary" style={{ fontSize: 12 }}>类型</Text>
                <Select
                  size="small"
                  style={{ width: "100%" }}
                  value={careCat}
                  onChange={(v) => setCareCat(v as CareEventCategory)}
                  options={Object.entries(CARE_CAT_META).map(([k, m]) => ({ value: k, label: `${m.emoji} ${m.label}` }))}
                />
              </Col>
              <Col span={5}>
                <Text type="secondary" style={{ fontSize: 12 }}>作用范围</Text>
                <Select
                  size="small"
                  style={{ width: "100%" }}
                  value={careScope}
                  onChange={(v) => setCareScope(v as "site" | "dog")}
                  options={[
                    { value: "site", label: "按场地批量" },
                    { value: "dog", label: "指定单只/多只狗" },
                  ]}
                />
              </Col>
              <Col span={7}>
                <Text type="secondary" style={{ fontSize: 12 }}>{careScope === "site" ? "选择场地" : "选择狗"}</Text>
                {careScope === "site" ? (
                  <Select
                    size="small"
                    style={{ width: "100%" }}
                    value={careSite}
                    onChange={setCareSite}
                    options={Array.from(new Set(["佛山博朗旺", ...tSiteOpts])).map((v) => ({ value: v, label: v }))}
                  />
                ) : (
                  <Select
                    size="small"
                    mode="multiple"
                    style={{ width: "100%" }}
                    placeholder="选狗"
                    value={careDogs}
                    onChange={setCareDogs}
                    options={tDogOpts}
                  />
                )}
              </Col>
              <Col span={14}>
                <Input
                  size="small"
                  value={careTitle}
                  onChange={(e) => setCareTitle(e.target.value)}
                  placeholder="具体内容，如：统一药浴（双甲脒+碘伏+妇炎洁） / 注射头孢 / 外用滴剂"
                />
              </Col>
              <Col span={7}>
                <Input size="small" value={careNote} onChange={(e) => setCareNote(e.target.value)} placeholder="备注（可选）" />
              </Col>
              <Col span={3}>
                <Button size="small" type="primary" block loading={careSaving} onClick={() => void handleAddCare()}>
                  添加
                </Button>
              </Col>
            </Row>
          </Card>

          <Table
            rowKey="id"
            size="small"
            pagination={{ pageSize: 10 }}
            dataSource={careEvents}
            columns={[
              { title: "日期", dataIndex: "date", width: 100 },
              {
                title: "类型",
                dataIndex: "category",
                width: 105,
                render: (c: string) => {
                  const cm = CARE_CAT_META[c] || CARE_CAT_META.other;
                  return <Tag color={cm.color} style={{ margin: 0 }}>{cm.emoji} {cm.label}</Tag>;
                },
              },
              {
                title: "对象",
                width: 125,
                render: (_, r) =>
                  r.scope_type === "site" ? (
                    <Tag color="blue" style={{ margin: 0 }}>场地: {r.site}</Tag>
                  ) : (
                    <Space size={4} wrap>
                      {(r.dogs || []).map((d) => <Tag key={d} style={{ margin: 0 }}>{d}</Tag>)}
                    </Space>
                  ),
              },
              {
                title: "护理 / 治疗内容",
                render: (_, r) => (
                  <div>
                    <div style={{ fontWeight: 500 }}>{r.title}</div>
                    {r.note && <div style={{ fontSize: 11, color: "var(--sl-text3)" }}>{r.note}</div>}
                  </div>
                ),
              },
              {
                title: "操作",
                width: 65,
                render: (_, r) => (
                  <Popconfirm title="删除这条护理/治疗记录？" onConfirm={() => void handleDeleteCare(r.id)}>
                    <Button size="small" type="link" danger>删除</Button>
                  </Popconfirm>
                ),
              },
            ]}
          />
        </Space>
      </Modal>

      <Modal
        open={reportModal}
        width={560}
        footer={null}
        title="📄 皮肤评估 Web 测试报告已生成"
        onCancel={() => setReportModal(false)}
      >
        {latestReport && (
          <Alert
            type="success"
            showIcon
            message="该链接为独立静态测试报告，同事在内网免登录即可只读查看或打印 PDF"
            description={
              <Space direction="vertical" style={{ width: "100%", marginTop: 8 }} size={8}>
                <Input
                  readOnly
                  value={`${window.location.origin}${latestReport.url}`}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Space>
                  <Button
                    size="small"
                    type="primary"
                    onClick={() => window.open(`${window.location.origin}${latestReport.url}`, "_blank")}
                  >
                    新窗口打开查看
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      const fullUrl = `${window.location.origin}${latestReport.url}`;
                      void navigator.clipboard?.writeText(fullUrl).then(() => message.success("分享链接已复制"));
                    }}
                  >
                    复制链接
                  </Button>
                </Space>
              </Space>
            }
          />
        )}
      </Modal>

      <Modal
        open={!!inspectCell}
        width={820}
        footer={null}
        title={
          inspectCell ? (
            <Space size={8} wrap>
              <span>{inspectCell.dog_name} · {inspectCell.date} 抓挠明细与视频核查</span>
              <TierTag v={inspectCell.ml_tier} />
              {inspectCell.vet_grade && <Tag color="purple" style={{ margin: 0 }}>兽医:{inspectCell.vet_grade}</Tag>}
            </Space>
          ) : ""
        }
        onCancel={() => setInspectCell(null)}
      >
        {inspectCell && (
          <Space direction="vertical" style={{ width: "100%" }} size={10}>
            <div style={{ padding: "8px 12px", borderRadius: 6, background: "var(--sl-subtle-bg)", border: "1px solid var(--sl-subtle-border)", fontSize: 12 }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginBottom: 4 }}>
                <span>佩戴 <b>{inspectCell.wear_hours.toFixed(1)}h</b></span>
                <span>当日统计抓挠 <b>{inspectCell.event_count} 次</b>（{inspectCell.scratch_per_h.toFixed(2)}次/h，3天平滑 {inspectCell.ema3_scratch_per_h.toFixed(2)}/h）</span>
                {inspectCell.rest_interrupted_count != null && (
                  <Tooltip title="静睡/静息满 10 分钟后突然痒醒抓挠的次数（已排除白天活动期间抓挠，不受主人晚睡作息影响）">
                    <Tag color={inspectCell.rest_interrupted_count >= 4 ? "volcano" : inspectCell.rest_interrupted_count >= 1 ? "purple" : "default"} style={{ margin: 0 }}>
                      打断睡眠 {inspectCell.rest_interrupted_count} 次
                    </Tag>
                  </Tooltip>
                )}
                {inspectCell.m30_acc != null && inspectCell.m30_acc > 0 && (
                  <Tooltip title="Karimjee 2024 标准化犬类 3 轴活力指标（ENMO, g）：M2=最活跃2分钟爆发力 · M30=最活跃30分钟运动质量 · M60=最活跃60分钟全天精力">
                    <Tag color="green" style={{ margin: 0 }}>
                      ⚡ 活力 M2:{inspectCell.m2_acc?.toFixed(2)}g · M30:{inspectCell.m30_acc.toFixed(2)}g · M60:{inspectCell.m60_acc?.toFixed(2)}g
                    </Tag>
                  </Tooltip>
                )}
                {inspectCell.ml_proba && (
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    概率 S0:{Math.round(inspectCell.ml_proba[0] * 100)}% · S1:{Math.round(inspectCell.ml_proba[1] * 100)}% · S2:{Math.round(inspectCell.ml_proba[2] * 100)}%
                  </Text>
                )}
              </div>
              {((inspectCell.reasons && inspectCell.reasons.length > 0) || inspectCell.reason_summary) && (
                <div style={{ color: "var(--sl-text)", marginTop: 4 }}>
                  <Text strong style={{ fontSize: 12 }}>判档原因：</Text>
                  {(inspectCell.reasons && inspectCell.reasons.length > 0 ? inspectCell.reasons : [inspectCell.reason_summary || "-"]).join("；")}
                </div>
              )}
              {inspectCell.top_features && inspectCell.top_features.length > 0 && (
                <div style={{ marginTop: 6, paddingTop: 6, borderTop: "1px solid rgba(255,255,255,0.08)" }}>
                  <div style={{ fontSize: 11, color: "var(--sl-text2)", marginBottom: 4 }}>
                    <Text strong style={{ fontSize: 12, color: "var(--sl-text)" }}>主导特征维度</Text>
                    {" "}（红「偏高」= 推向异常 S1/S2 ｜ 绿「正常」= 拉向正常 S0）
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: "4px 16px" }}>
                    {inspectCell.top_features.map((f) => (
                      <div key={f.key} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span style={{ width: 82, fontSize: 11, color: "var(--sl-text)", flexShrink: 0 }}>{f.label}</span>
                        <div style={{ flex: 1, height: 6, background: "rgba(255,255,255,0.12)", borderRadius: 3, overflow: "hidden" }}>
                          <div style={{ width: `${f.pct}%`, height: "100%", background: f.direction === "up" ? "#ff7875" : "#52c41a" }} />
                        </div>
                        <span style={{ width: 78, textAlign: "right", fontSize: 11, flexShrink: 0, color: f.direction === "up" ? "#ff7875" : "#73d13d" }}>
                          {f.direction === "up" ? "偏高" : "正常"} {f.value_str}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            {scratchLoading ? (
              <div style={{ textAlign: "center", padding: 32 }}><Spin tip="正在加载当天抓挠片段与视频任务..." /></div>
            ) : !scratchData || scratchData.tasks.length === 0 ? (
              <Alert type="info" message="当天暂无关联的视频/标注任务记录" />
            ) : (() => {
              const hourOf = (timeStr?: string): number | null => {
                const m = String(timeStr || "").match(/^(\d{1,2}):/);
                return m ? Number(m[1]) : null;
              };
              const bucketOf = (h: number | null): "night" | "morning" | "afternoon" | "evening" => {
                if (h === null) return "morning";
                if (h >= 22 || h < 6) return "night";
                if (h < 12) return "morning";
                if (h < 18) return "afternoon";
                return "evening";
              };
              const hasModel = Boolean(scratchData.model_spec);
              const effView: "model" | "db" = hasModel ? scratchSegView : "db";
              const segsOf = (t: SkinDayScratchTask) =>
                effView === "model" ? (t.model_segments || []) : (t.db_segments || t.segments || []);
              const allTasks = scratchData.tasks;
              type PeriodKey = "all" | "night" | "morning" | "afternoon" | "evening";
              const statsByPeriod: Record<PeriodKey, { files: number; activeFiles: number; segs: number; durSec: number; maxSec: number }> = {
                all: { files: 0, activeFiles: 0, segs: 0, durSec: 0, maxSec: 0 },
                night: { files: 0, activeFiles: 0, segs: 0, durSec: 0, maxSec: 0 },
                morning: { files: 0, activeFiles: 0, segs: 0, durSec: 0, maxSec: 0 },
                afternoon: { files: 0, activeFiles: 0, segs: 0, durSec: 0, maxSec: 0 },
                evening: { files: 0, activeFiles: 0, segs: 0, durSec: 0, maxSec: 0 },
              };
              for (const t of allTasks) {
                const segs = segsOf(t);
                const pk = bucketOf(hourOf(t.time_str));
                const tDur = segs.reduce((s, seg) => s + Number(seg.duration_sec || 0), 0);
                const tMax = segs.reduce((m, seg) => Math.max(m, Number(seg.duration_sec || 0)), 0);
                for (const key of ["all", pk] as PeriodKey[]) {
                  statsByPeriod[key].files += 1;
                  if (segs.length > 0) statsByPeriod[key].activeFiles += 1;
                  statsByPeriod[key].segs += segs.length;
                  statsByPeriod[key].durSec += tDur;
                  if (tMax > statsByPeriod[key].maxSec) statsByPeriod[key].maxSec = tMax;
                }
              }
              const visibleTasks = allTasks
                .filter((t) => {
                  if (scratchPeriod !== "all" && bucketOf(hourOf(t.time_str)) !== scratchPeriod) return false;
                  if (scratchOnlySeg && segsOf(t).length === 0) return false;
                  return true;
                })
                .sort((a, b) => {
                  const ha = segsOf(a).length > 0 ? 0 : 1;
                  const hb = segsOf(b).length > 0 ? 0 : 1;
                  if (ha !== hb) return ha - hb;
                  return a.sample_code.localeCompare(b.sample_code);
                });
              const periodTabs: Array<{ key: PeriodKey; name: string }> = [
                { key: "all", name: "全部" },
                { key: "night", name: "夜间 22–06时" },
                { key: "morning", name: "上午 06–12时" },
                { key: "afternoon", name: "下午 12–18时" },
                { key: "evening", name: "傍晚 18–22时" },
              ];
              const curPStat = statsByPeriod[scratchPeriod];
              const curPName = periodTabs.find((p) => p.key === scratchPeriod)?.name || "全部";
              return (
                <>
                  {hasModel && (
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                      <Space size={6} wrap>
                        <Text type="secondary" style={{ fontSize: 12 }}>片段来源：</Text>
                        <Button
                          size="small"
                          type={effView === "model" ? "primary" : "default"}
                          onClick={() => setScratchSegView("model")}
                        >
                          当前模型推理片段 ({scratchData.total_model_segments ?? 0}段)
                        </Button>
                        <Button
                          size="small"
                          type={effView === "db" ? "primary" : "default"}
                          onClick={() => setScratchSegView("db")}
                        >
                          标注库历史片段 ({scratchData.total_db_segments ?? 0}段)
                        </Button>
                        {scratchData.model_label && (
                          <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>{scratchData.model_label}</Tag>
                        )}
                      </Space>
                    </div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                    <Space size={4} wrap>
                      {periodTabs.map((p) => {
                        const st = statsByPeriod[p.key];
                        return (
                          <Button
                            key={p.key}
                            size="small"
                            type={scratchPeriod === p.key ? "primary" : "default"}
                            style={p.key === "night" && scratchPeriod !== "night" ? { borderColor: "#722ed1", color: "#b37feb" } : undefined}
                            onClick={() => setScratchPeriod(p.key)}
                          >
                            {p.name} · {st.segs}段
                          </Button>
                        );
                      })}
                    </Space>
                    <Checkbox checked={scratchOnlySeg} onChange={(e) => setScratchOnlySeg(e.target.checked)}>
                      只看有抓挠片段
                    </Checkbox>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 14, padding: "6px 10px", borderRadius: 6, background: scratchPeriod === "night" ? "rgba(114,46,209,0.12)" : "rgba(255,255,255,0.04)", border: `1px solid ${scratchPeriod === "night" ? "rgba(114,46,209,0.35)" : "rgba(255,255,255,0.08)"}`, fontSize: 12 }}>
                    <Text strong style={{ fontSize: 12 }}>{curPName} 汇总：</Text>
                    <span>抓挠 <b>{curPStat.segs} 段</b> <Text type="secondary" style={{ fontSize: 11 }}>({curPStat.activeFiles}/{curPStat.files} 个小时文件有抓挠)</Text></span>
                    <span>总时长 <b>{fmtDurCn(curPStat.durSec)}</b> <Text type="secondary" style={{ fontSize: 11 }}>({curPStat.durSec.toFixed(1)}s)</Text></span>
                    <span>最长单次 <b>{curPStat.maxSec > 0 ? `${curPStat.maxSec.toFixed(1)}秒` : "-"}</b></span>
                  </div>
                  <Table
                    rowKey="sample_id"
                    size="small"
                    pagination={{ pageSize: 8 }}
                    dataSource={visibleTasks}
                    columns={[
                      {
                        title: "时段 / 项圈",
                        width: 195,
                        render: (_, t) => {
                          const segs = segsOf(t);
                          const isNight = bucketOf(hourOf(t.time_str)) === "night";
                          const tDur = segs.reduce((s, seg) => s + Number(seg.duration_sec || 0), 0);
                          const tMax = segs.reduce((m, seg) => Math.max(m, Number(seg.duration_sec || 0)), 0);
                          return (
                            <Space direction="vertical" size={2}>
                              <Space size={4}>
                                <Text strong>{t.time_str || t.sample_code}</Text>
                                {isNight && <Tag color="purple" style={{ margin: 0, fontSize: 10 }}>夜间</Tag>}
                                <Tag style={{ margin: 0, fontSize: 10 }}>{t.imu}</Tag>
                              </Space>
                              {segs.length > 0 && (
                                <Text type="secondary" style={{ fontSize: 11 }}>
                                  {segs.length}段 · 总{fmtDurCn(tDur)} · 最长{tMax.toFixed(1)}s
                                </Text>
                              )}
                            </Space>
                          );
                        },
                      },
                  {
                    title: "抓挠片段（起止秒 · 时长）",
                    render: (_, t) => {
                      const segs = segsOf(t);
                      return segs.length === 0 ? (
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {effView === "model"
                            ? "当前模型未检出抓挠"
                            : t.task_id
                              ? "无库内抓挠标注"
                              : "未建标注任务（可直接播放原始视频）"}
                        </Text>
                      ) : (
                        <Space size={[4, 4]} wrap>
                          {segs.map((seg, idx) => {
                            const fmtSec = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
                            const isHuman = seg.source_type.toUpperCase() === "HUMAN" || seg.ai_confirmed;
                            const isModel = seg.source_type.toUpperCase() === "MODEL";
                            return (
                              <Tag
                                key={idx}
                                color={isModel ? "blue" : seg.uncertain ? "gold" : isHuman ? "green" : "orange"}
                                style={{ margin: 0, fontSize: 11, cursor: (t.task_id && t.has_video) || t.video_file_id ? "pointer" : "default" }}
                                onClick={
                                  t.task_id && t.has_video
                                    ? () => void openVideoTask(t.task_id!, segs, seg)
                                    : t.video_file_id
                                    ? () => void openDirectVideo(t.video_file_id!, `${inspectCell.dog_name} · ${inspectCell.date} ${t.time_str} (${t.imu})`, segs, seg)
                                    : undefined
                                }
                              >
                                {fmtSec(seg.start_sec)}~{fmtSec(seg.end_sec)} ({seg.duration_sec}s)
                                {seg.ai_confirmed ? " ✓" : seg.uncertain ? " ?" : ""}
                              </Tag>
                            );
                          })}
                        </Space>
                      );
                    },
                  },
                  {
                    title: "操作",
                    width: 125,
                    render: (_, t) =>
                      t.task_id && t.has_video ? (
                        <Button
                          size="small"
                          type={segsOf(t).length > 0 ? "primary" : "default"}
                          icon={<PlayCircleOutlined />}
                          onClick={() => void openVideoTask(t.task_id!, segsOf(t))}
                        >
                          看视频核查
                        </Button>
                      ) : t.video_file_id ? (
                        <Button
                          size="small"
                          icon={<PlayCircleOutlined />}
                          onClick={() => void openDirectVideo(t.video_file_id!, `${inspectCell.dog_name} · ${inspectCell.date} ${t.time_str} (${t.imu})`, segsOf(t))}
                        >
                          播放原视频
                        </Button>
                      ) : (
                        <Button size="small" disabled>无视频</Button>
                      ),
                  },
                ]}
              />
                </>
              );
            })()}
          </Space>
        )}
      </Modal>

      <Modal
        open={!!featModalModel}
        width={640}
        footer={null}
        title={
          featModalModel ? (
            <Space size={6}>
              <UpstreamOriginTag src={featModalModel.upstream_source} snaps={snaps} name={featModalModel.name} />
              <AlgoTag algo={featModalModel.algo} />
              <span>特征权重与诊断：{featModalModel.name}</span>
            </Space>
          ) : ""
        }
        onCancel={() => setFeatModalModel(null)}
      >
        {featModalModel && (
          <Space direction="vertical" style={{ width: "100%" }} size={16}>
            <div>
              <Text strong style={{ fontSize: 13 }}>特征权重排行（模型最看重哪些维度）</Text>
              <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                {(featModalModel.feature_importances || []).slice(0, 10).map((f) => (
                  <div key={f.key} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                    <span style={{ width: 175, color: "var(--sl-text)" }}>{f.label}</span>
                    <div style={{ flex: 1, height: 10, background: "rgba(255,255,255,0.08)", borderRadius: 4, overflow: "hidden" }}>
                      <div style={{ width: `${Math.min(100, f.importance * 2.5)}%`, height: "100%", background: "#1677ff" }} />
                    </div>
                    <span style={{ width: 42, textAlign: "right", fontWeight: 600 }}>{f.importance}%</span>
                  </div>
                ))}
              </div>
            </div>
            {featModalModel.cv_metrics?.confusion_matrix && (
              <ConfusionMatrixHeatmap cm={featModalModel.cv_metrics.confusion_matrix} />
            )}
          </Space>
        )}
      </Modal>

      <Modal
        open={!!directVideo}
        width={920}
        footer={null}
        destroyOnClose
        title={
          directVideo ? (
            <Space wrap>
              <span>{directVideo.title}</span>
              <Tag color="gold" style={{ margin: 0, fontSize: 11 }}>该日尚未建标注任务 · 直接核查原视频</Tag>
            </Space>
          ) : "视频播放"
        }
        onCancel={() => setDirectVideo(null)}
      >
        {directVideo && (() => {
          const fmtSec = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
          const activeSeg = directVideo.activeIdx != null ? directVideo.segs[directVideo.activeIdx] : null;
          const jumpTo = (idx: number) => {
            const seg = directVideo.segs[idx];
            if (!seg) return;
            setDirectVideo((prev) => (prev ? { ...prev, activeIdx: idx, loopSeg: true } : prev));
            const v = document.getElementById("skin-direct-video") as HTMLVideoElement | null;
            if (v) {
              v.currentTime = Math.max(0, seg.start_sec - 2);
              v.playbackRate = directVideo.rate;
              void v.play().catch(() => {});
            }
          };
          return (
            <Space direction="vertical" style={{ width: "100%" }} size={10}>
              <video
                id="skin-direct-video"
                src={directVideo.url}
                controls
                autoPlay
                playsInline
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  v.playbackRate = directVideo.rate;
                  if (activeSeg) v.currentTime = Math.max(0, activeSeg.start_sec - 2);
                }}
                onTimeUpdate={(e) => {
                  if (!directVideo.loopSeg || !activeSeg) return;
                  const v = e.currentTarget;
                  if (v.currentTime > activeSeg.end_sec + 2) {
                    v.currentTime = Math.max(0, activeSeg.start_sec - 2);
                  }
                }}
                style={{ width: "100%", maxHeight: 520, background: "#000", borderRadius: 6 }}
              />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <Space size={6} wrap>
                  <Text type="secondary" style={{ fontSize: 12 }}>倍速：</Text>
                  {[0.5, 1, 2, 4].map((r) => (
                    <Button
                      key={r}
                      size="small"
                      type={directVideo.rate === r ? "primary" : "default"}
                      onClick={() => {
                        setDirectVideo((prev) => (prev ? { ...prev, rate: r } : prev));
                        const v = document.getElementById("skin-direct-video") as HTMLVideoElement | null;
                        if (v) v.playbackRate = r;
                      }}
                    >
                      {r}x
                    </Button>
                  ))}
                  {activeSeg && (
                    <Button
                      size="small"
                      type={directVideo.loopSeg ? "primary" : "default"}
                      onClick={() => setDirectVideo((prev) => (prev ? { ...prev, loopSeg: !prev.loopSeg } : prev))}
                    >
                      {directVideo.loopSeg ? `🔁 循环本段 (${fmtSec(activeSeg.start_sec)}~${fmtSec(activeSeg.end_sec)})` : "已关循环（自由播放）"}
                    </Button>
                  )}
                </Space>
                {directVideo.segs.length > 1 && directVideo.activeIdx != null && (
                  <Space size={6}>
                    <Button size="small" disabled={directVideo.activeIdx <= 0} onClick={() => jumpTo(directVideo.activeIdx! - 1)}>上一抓挠</Button>
                    <Text type="secondary" style={{ fontSize: 12 }}>{directVideo.activeIdx + 1} / {directVideo.segs.length}</Text>
                    <Button size="small" disabled={directVideo.activeIdx >= directVideo.segs.length - 1} onClick={() => jumpTo(directVideo.activeIdx! + 1)}>下一抓挠</Button>
                  </Space>
                )}
              </div>
              {directVideo.segs.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, maxHeight: 110, overflowY: "auto", padding: "6px 8px", background: "rgba(255,255,255,0.03)", borderRadius: 6 }}>
                  <Text type="secondary" style={{ fontSize: 12, width: "100%" }}>点任意抓挠时段直接跳转并循环播放（前后各多看 2s）：</Text>
                  {directVideo.segs.map((seg, idx) => (
                    <Tag
                      key={idx}
                      color={directVideo.activeIdx === idx ? "purple" : "blue"}
                      style={{ margin: 0, cursor: "pointer", fontSize: 12, fontWeight: directVideo.activeIdx === idx ? 700 : 400 }}
                      onClick={() => jumpTo(idx)}
                    >
                      ▶ {fmtSec(seg.start_sec)}~{fmtSec(seg.end_sec)} ({seg.duration_sec}s)
                    </Tag>
                  ))}
                </div>
              )}
            </Space>
          );
        })()}
      </Modal>

      <AnnotationWorkspace
        task={wsTask}
        labels={wsLabels}
        focusLabelName="抓挠"
        hideCandidates
        extraFocusSegments={wsExtraSegs}
        initialSeekRange={wsSeekRange}
        initialSeekMs={wsSeekRange ? Math.round((wsSeekRange.startMs + wsSeekRange.endMs) / 2) : undefined}
        readOnly
        onClose={() => { setWsTask(null); setWsExtraSegs([]); setWsSeekRange(null); }}
      />
    </Space>
  );
}
