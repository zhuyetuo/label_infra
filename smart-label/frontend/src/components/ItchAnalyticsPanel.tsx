import { useEffect, useMemo, useState } from "react";
import { Empty, Segmented, Space, Spin, Table, Tag, Tooltip, Typography } from "antd";
import request from "@/utils/request";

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
  wear_hours: number;
  rate_per_hour: number | null;
}

export interface ItchDogBaseline {
  dog_key: string;
  site: string;
  dog_name: string;
  days: number;
  valid_days: number;
  median_rate_per_hour: number;
  mean_rate_per_hour: number;
  avg_daily_count: number;
  avg_daily_duration_s: number;
  max_single_duration_s: number;
  latest_date: string;
  latest_count: number;
  latest_duration_s: number;
  latest_rate_per_hour: number;
  ratio_vs_self: number | null;
  ratio_vs_group: number;
}

export interface ItchAnalyticsResp {
  model: string;
  group_baseline: {
    healthy_ref_rate_per_hour: number;
    cohort_median_rate_per_hour: number;
    cohort_mean_rate_per_hour: number;
    cohort_p75_rate_per_hour: number;
    valid_dog_days: number;
  };
  dog_baselines: ItchDogBaseline[];
  daily_rows: ItchDailyRow[];
}

type MetricKey = "rate_per_hour" | "scratch_count" | "scratch_duration_s" | "max_scratch_duration_s";

const SITE_SHORT: Record<string, string> = {
  bolangwang: "博朗旺",
  yingpeng: "影棚",
};

const METRIC_META: Record<MetricKey, { label: string; unit: string; color: string }> = {
  rate_per_hour: { label: "每小时抓挠", unit: "次/h", color: "#52c41a" },
  scratch_count: { label: "抓挠次数", unit: "次", color: "#ff7875" },
  scratch_duration_s: { label: "抓挠总时长", unit: "s", color: "#faad14" },
  max_scratch_duration_s: { label: "最长单次", unit: "s", color: "#b37feb" },
};

export default function ItchAnalyticsPanel({
  model,
  siteFilter,
  onJumpDayDog,
}: {
  model: string;
  siteFilter: string;
  onJumpDayDog?: (date: string, dogKey: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ItchAnalyticsResp | null>(null);
  const [selectedDog, setSelectedDog] = useState<string>("");
  const [metric, setMetric] = useState<MetricKey>("rate_per_hour");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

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
  }, [model]);

  const filteredDogs = useMemo(() => {
    const list = data?.dog_baselines ?? [];
    return siteFilter === "__all" ? list : list.filter((d) => d.site === siteFilter);
  }, [data, siteFilter]);

  const activeDogKey = useMemo(() => {
    if (selectedDog && filteredDogs.some((d) => d.dog_key === selectedDog)) return selectedDog;
    return filteredDogs[0]?.dog_key ?? "";
  }, [filteredDogs, selectedDog]);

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

  const filteredRows = useMemo(() => {
    const list = data?.daily_rows ?? [];
    return siteFilter === "__all" ? list : list.filter((r) => r.site === siteFilter);
  }, [data, siteFilter]);

  const maxDayRow = useMemo(() => {
    let best: ItchDailyRow | null = null;
    for (const r of filteredRows) {
      if (!best || r.scratch_count > best.scratch_count) best = r;
    }
    return best;
  }, [filteredRows]);

  const alertDogsCount = useMemo(
    () => filteredDogs.filter((d) => d.ratio_vs_self != null && d.ratio_vs_self >= 2.0 && d.latest_count >= 5).length,
    [filteredDogs],
  );

  if (loading && !data) {
    return (
      <div style={{ textAlign: "center", padding: "48px 0" }}>
        <Spin tip="正在汇总全部已缓存日期的瘙痒数据..." />
      </div>
    );
  }
  if (!data || filteredDogs.length === 0) {
    return <Empty description="当前模型与场地筛选下暂无已缓存的瘙痒数据" style={{ padding: "36px 0" }} />;
  }

  const gb = data.group_baseline;
  const meta = METRIC_META[metric];

  const W = 900;
  const H = 190;
  const PL = 40;
  const PR = 16;
  const PT = 14;
  const PB = 26;
  const cw = W - PL - PR;
  const ch = H - PT - PB;
  const vals = dogRows.map((r) => {
    const v = r[metric];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  });
  const selfRef = metric === "rate_per_hour" ? (activeBaseline?.median_rate_per_hour ?? 0) : 0;
  const groupRef = metric === "rate_per_hour" ? gb.healthy_ref_rate_per_hour : 0;
  const yMax = Math.max(1, ...vals, selfRef, groupRef) * 1.15;
  const xAt = (i: number) => (dogRows.length <= 1 ? PL + cw / 2 : PL + (i / (dogRows.length - 1)) * cw);
  const yAt = (v: number) => PT + ch - (Math.max(0, v) / yMax) * ch;
  const linePath = dogRows.map((r, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(vals[i]).toFixed(1)}`).join(" ");
  const hoverRow = hoverIdx !== null ? dogRows[hoverIdx] : null;
  const rateColor = (v: number | null) =>
    v == null ? undefined : v >= gb.healthy_ref_rate_per_hour * 2 ? "#ff7875" : v >= gb.healthy_ref_rate_per_hour ? "#faad14" : "#95de64";

  const summaryTip = (
    <div style={{ fontSize: 12, lineHeight: 1.7 }}>
      <div>群体健康参考：{gb.healthy_ref_rate_per_hour} 次/h</div>
      <div>本群中位 {gb.cohort_median_rate_per_hour} · 均值 {gb.cohort_mean_rate_per_hour} · P75 {gb.cohort_p75_rate_per_hour} 次/h</div>
      <div>有效狗天 {gb.valid_dog_days}（佩戴 ≥4h 才计入基线）</div>
      {maxDayRow && <div>单日最高：{maxDayRow.dog_name} {maxDayRow.date} {maxDayRow.scratch_count} 次</div>}
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, height: "calc(100vh - 190px)", minHeight: 480 }}>
      {/* 一行概览：悬停看详细 */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12 }}>
        <Tooltip title={summaryTip}>
          <Tag color="green" style={{ margin: 0, cursor: "help" }}>群体基线 {gb.healthy_ref_rate_per_hour} 次/h</Tag>
        </Tooltip>
        <Tag style={{ margin: 0 }}>{filteredDogs.length} 只 · {gb.valid_dog_days} 狗天</Tag>
        {alertDogsCount > 0 ? (
          <Tag color="warning" style={{ margin: 0 }}>{alertDogsCount} 只最新日 ≥2× 自身基线</Tag>
        ) : (
          <Tag color="success" style={{ margin: 0 }}>各犬均在基线内</Tag>
        )}
      </div>

      <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: "240px 1fr", gap: 10 }}>
        {/* 左：狗狗列表（按个体基线降序） */}
        <div style={{ overflowY: "auto", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 8, padding: 6 }}>
          {filteredDogs.map((d) => {
            const isSel = d.dog_key === activeDogKey;
            const warn = d.ratio_vs_self != null && d.ratio_vs_self >= 2.0 && d.latest_count >= 5;
            return (
              <Tooltip
                key={d.dog_key}
                placement="right"
                title={
                  <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                    <div>日均 {d.avg_daily_count} 次 / {Math.round(d.avg_daily_duration_s)}s · 最长单次 {d.max_single_duration_s}s</div>
                    <div>最新 {d.latest_date}：{d.latest_count} 次（自身 {d.ratio_vs_self ?? "-"}× · 群体 {d.ratio_vs_group}×）</div>
                    <div>有效天数 {d.valid_days}/{d.days}</div>
                  </div>
                }
              >
                <div
                  onClick={() => { setSelectedDog(d.dog_key); setHoverIdx(null); }}
                  style={{
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "6px 8px",
                    marginBottom: 2,
                    borderRadius: 6,
                    background: isSel ? "rgba(22,119,255,0.18)" : "transparent",
                    borderLeft: `3px solid ${isSel ? "#1677ff" : warn ? "#faad14" : "transparent"}`,
                  }}
                >
                  <Space size={6}>
                    <span style={{ fontSize: 10, color: d.site === "bolangwang" ? "#69b1ff" : "#b37feb" }}>
                      {SITE_SHORT[d.site] ?? d.site}
                    </span>
                    <Text strong={isSel} style={{ fontSize: 13 }}>{d.dog_name}</Text>
                  </Space>
                  <span style={{ fontSize: 12, fontWeight: 600, color: rateColor(d.median_rate_per_hour) }}>
                    {d.median_rate_per_hour}
                  </span>
                </div>
              </Tooltip>
            );
          })}
        </div>

        {/* 右：选中狗的趋势 + 明细 */}
        {activeBaseline ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <Space size={10} wrap>
                <Text strong style={{ fontSize: 15 }}>{activeBaseline.dog_name}</Text>
                <span style={{ fontSize: 12 }}>
                  个体基线 <b style={{ color: "#69b1ff" }}>{activeBaseline.median_rate_per_hour}</b> 次/h
                </span>
                <span style={{ fontSize: 12, opacity: 0.75 }}>
                  日均 {activeBaseline.avg_daily_count} 次 · {Math.round(activeBaseline.avg_daily_duration_s)}s · 最长 {activeBaseline.max_single_duration_s}s
                </span>
              </Space>
              <Segmented
                size="small"
                value={metric}
                onChange={(v) => setMetric(v as MetricKey)}
                options={[
                  { label: "次/h", value: "rate_per_hour" },
                  { label: "次数", value: "scratch_count" },
                  { label: "总时长", value: "scratch_duration_s" },
                  { label: "最长单次", value: "max_scratch_duration_s" },
                ]}
              />
            </div>

            <div style={{ position: "relative", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 8 }}>
              <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: 190, display: "block" }}>
                {[0, 0.5, 1].map((frac) => {
                  const y = PT + ch - frac * ch;
                  return (
                    <g key={frac}>
                      <line x1={PL} y1={y} x2={W - PR} y2={y} stroke="rgba(255,255,255,0.07)" />
                      <text x={PL - 6} y={y + 4} textAnchor="end" fontSize={10} fill="rgba(255,255,255,0.4)">
                        {(yMax * frac).toFixed(metric === "rate_per_hour" ? 1 : 0)}
                      </text>
                    </g>
                  );
                })}
                {groupRef > 0 && (
                  <line x1={PL} y1={yAt(groupRef)} x2={W - PR} y2={yAt(groupRef)} stroke="#52c41a" strokeDasharray="5,4" />
                )}
                {selfRef > 0 && (
                  <line x1={PL} y1={yAt(selfRef)} x2={W - PR} y2={yAt(selfRef)} stroke="#4096ff" strokeDasharray="4,3" />
                )}
                {dogRows.length > 1 && <path d={linePath} fill="none" stroke={meta.color} strokeWidth={2} />}
                {dogRows.map((r, i) => {
                  const x = xAt(i);
                  const showTick = dogRows.length <= 16 || i % Math.ceil(dogRows.length / 12) === 0 || i === dogRows.length - 1;
                  return (
                    <g
                      key={r.date}
                      style={{ cursor: "pointer" }}
                      onMouseEnter={() => setHoverIdx(i)}
                      onMouseLeave={() => setHoverIdx(null)}
                      onClick={() => onJumpDayDog?.(r.date, r.dog_key)}
                    >
                      <rect x={x - 12} y={PT} width={24} height={ch} fill="transparent" />
                      <circle cx={x} cy={yAt(vals[i])} r={hoverIdx === i ? 5 : 3} fill={meta.color} stroke="#141414" strokeWidth={1} />
                      {showTick && (
                        <text x={x} y={H - 8} textAnchor="middle" fontSize={10} fill="rgba(255,255,255,0.45)">{r.date.slice(5)}</text>
                      )}
                    </g>
                  );
                })}
              </svg>
              {metric === "rate_per_hour" && (
                <div style={{ position: "absolute", left: 46, top: 4, fontSize: 10.5, opacity: 0.7 }}>
                  <span style={{ color: "#69b1ff" }}>— 个体</span>　<span style={{ color: "#73d13d" }}>— 群体</span>
                </div>
              )}
              {hoverRow && (
                <div style={{ position: "absolute", top: 6, right: 10, background: "rgba(20,20,20,0.92)", border: "1px solid rgba(255,255,255,0.18)", borderRadius: 6, padding: "4px 8px", fontSize: 11.5, lineHeight: 1.6, pointerEvents: "none" }}>
                  <div style={{ fontWeight: 700 }}>{hoverRow.date}</div>
                  <div>{hoverRow.scratch_count} 次 · {Math.round(hoverRow.scratch_duration_s)}s · {hoverRow.rate_per_hour ?? "-"} 次/h</div>
                  <div style={{ opacity: 0.7 }}>最长 {hoverRow.max_scratch_duration_s}s · 夜间 {hoverRow.night_count} 次 · 佩戴 {hoverRow.wear_hours}h</div>
                </div>
              )}
            </div>

            <div style={{ flex: 1, minHeight: 0, overflow: "auto", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 8 }}>
              <Table
                size="small"
                sticky
                rowKey={(r) => `${r.date}_${r.dog_key}`}
                dataSource={[...dogRows].reverse()}
                pagination={false}
                onRow={(r) => ({ onDoubleClick: () => onJumpDayDog?.(r.date, r.dog_key), style: { cursor: "pointer" } })}
                columns={[
                  { title: "日期", dataIndex: "date", width: 100, render: (v: string) => v.slice(5) },
                  { title: "次数", dataIndex: "scratch_count", width: 70, sorter: (a, b) => a.scratch_count - b.scratch_count },
                  { title: "总时长", dataIndex: "scratch_duration_s", width: 80, sorter: (a, b) => a.scratch_duration_s - b.scratch_duration_s, render: (v: number) => `${Math.round(v)}s` },
                  {
                    title: "次/h",
                    dataIndex: "rate_per_hour",
                    width: 80,
                    sorter: (a, b) => (a.rate_per_hour ?? -1) - (b.rate_per_hour ?? -1),
                    render: (v: number | null) => <span style={{ color: rateColor(v), fontWeight: 600 }}>{v ?? "-"}</span>,
                  },
                  { title: "最长单次", dataIndex: "max_scratch_duration_s", width: 85, render: (v: number) => `${v}s` },
                  { title: "夜间", dataIndex: "night_count", width: 65 },
                  { title: "佩戴", dataIndex: "wear_hours", width: 70, render: (v: number) => `${v}h` },
                  {
                    title: "",
                    width: 60,
                    render: (_: unknown, r: ItchDailyRow) => <a onClick={() => onJumpDayDog?.(r.date, r.dog_key)}>查看</a>,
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
