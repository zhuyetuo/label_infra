import { useEffect, useMemo, useState } from "react";
import { Card, Col, Empty, Row, Segmented, Space, Spin, Statistic, Table, Tag, Tooltip, Typography } from "antd";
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

  // SVG chart dimensions
  const W = 920;
  const H = 220;
  const PL = 46;
  const PR = 20;
  const PT = 20;
  const PB = 34;
  const cw = W - PL - PR;
  const ch = H - PT - PB;

  const vals = dogRows.map((r) => {
    const v = r[metric];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  });
  const selfRef = metric === "rate_per_hour" ? (activeBaseline?.median_rate_per_hour ?? 0) : 0;
  const groupRef = metric === "rate_per_hour" ? gb.healthy_ref_rate_per_hour : 0;
  const rawMax = Math.max(1, ...vals, selfRef, groupRef);
  const yMax = rawMax * 1.18;
  const xAt = (i: number) => (dogRows.length <= 1 ? PL + cw / 2 : PL + (i / (dogRows.length - 1)) * cw);
  const yAt = (v: number) => PT + ch - (Math.max(0, v) / yMax) * ch;
  const linePath = dogRows.map((r, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(vals[i]).toFixed(1)}`).join(" ");
  const hoverRow = hoverIdx !== null ? dogRows[hoverIdx] : null;

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      {/* 1. 顶部 4 项核心基线指标 */}
      <Row gutter={[10, 10]}>
        <Col xs={12} md={6}>
          <Card size="small" styles={{ body: { padding: "10px 14px" } }}>
            <Statistic
              title={<span style={{ fontSize: 12 }}>群体健康参考基线</span>}
              value={gb.healthy_ref_rate_per_hour}
              suffix="次/h"
              valueStyle={{ fontSize: 20, color: "#52c41a" }}
            />
            <Text type="secondary" style={{ fontSize: 11.5 }}>
              本群中位 {gb.cohort_median_rate_per_hour} · P75 {gb.cohort_p75_rate_per_hour} 次/h
            </Text>
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" styles={{ body: { padding: "10px 14px" } }}>
            <Statistic
              title={<span style={{ fontSize: 12 }}>监测狗狗 / 有效狗天</span>}
              value={`${filteredDogs.length} 只`}
              suffix={`/ ${gb.valid_dog_days} 天`}
              valueStyle={{ fontSize: 20 }}
            />
            <Text type="secondary" style={{ fontSize: 11.5 }}>
              仅有效佩戴 ≥4h 计入基线统计
            </Text>
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" styles={{ body: { padding: "10px 14px" } }}>
            <Statistic
              title={<span style={{ fontSize: 12 }}>单日最高抓挠</span>}
              value={maxDayRow ? maxDayRow.scratch_count : 0}
              suffix="次"
              valueStyle={{ fontSize: 20, color: "#ff7875" }}
            />
            <Text type="secondary" style={{ fontSize: 11.5 }}>
              {maxDayRow ? `${maxDayRow.dog_name} · ${maxDayRow.date} (${Math.round(maxDayRow.scratch_duration_s)}s)` : "-"}
            </Text>
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" styles={{ body: { padding: "10px 14px" } }}>
            <Statistic
              title={<span style={{ fontSize: 12 }}>最新日偏离自身 ≥2x</span>}
              value={alertDogsCount}
              suffix="只"
              valueStyle={{ fontSize: 20, color: alertDogsCount > 0 ? "#faad14" : "#52c41a" }}
            />
            <Text type="secondary" style={{ fontSize: 11.5 }}>
              {alertDogsCount > 0 ? "建议重点点开查看趋势与视频" : "当前各犬最新抓挠均在基线内"}
            </Text>
          </Card>
        </Col>
      </Row>

      {/* 2. 全部狗狗个体基线速览（点击切换下方趋势图） */}
      <Card
        size="small"
        title={<span style={{ fontSize: 13 }}>各犬个体瘙痒基线（点击切换趋势图）</span>}
        styles={{ body: { padding: "10px 12px" } }}
      >
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(175px, 1fr))", gap: 8 }}>
          {filteredDogs.map((d) => {
            const isSel = d.dog_key === activeDogKey;
            const highSelf = d.ratio_vs_self != null && d.ratio_vs_self >= 2.0 && d.latest_count >= 5;
            return (
              <div
                key={d.dog_key}
                onClick={() => { setSelectedDog(d.dog_key); setHoverIdx(null); }}
                style={{
                  cursor: "pointer",
                  padding: "8px 10px",
                  borderRadius: 6,
                  border: isSel ? "1.5px solid #1677ff" : highSelf ? "1px solid rgba(250,173,20,0.6)" : "1px solid rgba(255,255,255,0.12)",
                  background: isSel ? "rgba(22,119,255,0.14)" : "rgba(255,255,255,0.02)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                  <Space size={4}>
                    <Tag color={d.site === "bolangwang" ? "blue" : "purple"} style={{ margin: 0, fontSize: 10, padding: "0 4px", lineHeight: "16px" }}>
                      {SITE_SHORT[d.site] ?? d.site}
                    </Tag>
                    <Text strong style={{ fontSize: 12.5 }}>{d.dog_name}</Text>
                  </Space>
                  <Text style={{ fontSize: 11.5, color: highSelf ? "#faad14" : "#95de64" }}>
                    {d.median_rate_per_hour}次/h
                  </Text>
                </div>
                <div style={{ marginTop: 4, fontSize: 11, color: "rgba(255,255,255,0.62)", display: "flex", justifyContent: "space-between" }}>
                  <span>均 {d.avg_daily_count}次 / {Math.round(d.avg_daily_duration_s)}s</span>
                  <span>最长 {Math.round(d.max_single_duration_s)}s</span>
                </div>
                <div style={{ marginTop: 2, fontSize: 10.5, color: highSelf ? "#ffd666" : "rgba(255,255,255,0.48)" }}>
                  最新({d.latest_date.slice(5)}): {d.latest_count}次 · 群体{d.ratio_vs_group}x
                  {d.ratio_vs_self != null ? ` · 自身${d.ratio_vs_self}x` : ""}
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      {/* 3. 单犬每日趋势图 */}
      {activeBaseline && (
        <Card
          size="small"
          title={
            <Space size={8} wrap>
              <Text strong style={{ fontSize: 13 }}>
                {activeBaseline.dog_name}（{SITE_SHORT[activeBaseline.site] ?? activeBaseline.site}）每日瘙痒趋势
              </Text>
              <Tag color="blue" style={{ margin: 0 }}>个体基线 {activeBaseline.median_rate_per_hour} 次/h</Tag>
              <Tag color="green" style={{ margin: 0 }}>群体基线 {gb.healthy_ref_rate_per_hour} 次/h</Tag>
              <Tag style={{ margin: 0 }}>历史最长单次 {activeBaseline.max_single_duration_s}s</Tag>
            </Space>
          }
          extra={
            <Segmented
              size="small"
              value={metric}
              onChange={(v) => setMetric(v as MetricKey)}
              options={[
                { label: "每小时(次/h)", value: "rate_per_hour" },
                { label: "抓挠次数", value: "scratch_count" },
                { label: "总时长(s)", value: "scratch_duration_s" },
                { label: "最长单次(s)", value: "max_scratch_duration_s" },
              ]}
            />
          }
          styles={{ body: { padding: "8px 12px" } }}
        >
          <div style={{ position: "relative", width: "100%", overflowX: "auto" }}>
            <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: 220, display: "block" }}>
              {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                const y = PT + ch - frac * ch;
                const label = (yMax * frac).toFixed(metric === "rate_per_hour" ? 1 : 0);
                return (
                  <g key={frac}>
                    <line x1={PL} y1={y} x2={W - PR} y2={y} stroke="rgba(255,255,255,0.08)" strokeWidth={1} />
                    <text x={PL - 6} y={y + 4} textAnchor="end" fontSize={10} fill="rgba(255,255,255,0.45)">
                      {label}
                    </text>
                  </g>
                );
              })}

              {metric === "rate_per_hour" && groupRef > 0 && (
                <g>
                  <line x1={PL} y1={yAt(groupRef)} x2={W - PR} y2={yAt(groupRef)} stroke="#52c41a" strokeWidth={1.2} strokeDasharray="5,4" />
                  <text x={W - PR - 2} y={yAt(groupRef) - 4} textAnchor="end" fontSize={10} fill="#73d13d">
                    群体健康 {groupRef}
                  </text>
                </g>
              )}
              {metric === "rate_per_hour" && selfRef > 0 && (
                <g>
                  <line x1={PL} y1={yAt(selfRef)} x2={W - PR} y2={yAt(selfRef)} stroke="#4096ff" strokeWidth={1.2} strokeDasharray="4,3" />
                  <text x={PL + 4} y={yAt(selfRef) - 4} textAnchor="start" fontSize={10} fill="#69b1ff">
                    个体基线 {selfRef}
                  </text>
                </g>
              )}

              {dogRows.length > 1 && (
                <path d={linePath} fill="none" stroke={meta.color} strokeWidth={2} />
              )}

              {dogRows.map((r, i) => {
                const x = xAt(i);
                const y = yAt(vals[i]);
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
                    <circle
                      cx={x}
                      cy={y}
                      r={hoverIdx === i ? 5 : 3.2}
                      fill={meta.color}
                      stroke="#141414"
                      strokeWidth={1.2}
                    />
                    {showTick && (
                      <text x={x} y={H - 12} textAnchor="middle" fontSize={10} fill="rgba(255,255,255,0.5)">
                        {r.date.slice(5)}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
            {hoverRow && (
              <div
                style={{
                  position: "absolute",
                  top: 6,
                  right: 14,
                  background: "rgba(20,20,20,0.92)",
                  border: "1px solid rgba(255,255,255,0.2)",
                  borderRadius: 6,
                  padding: "6px 10px",
                  fontSize: 11.5,
                  lineHeight: 1.6,
                  pointerEvents: "none",
                }}
              >
                <div style={{ fontWeight: 700 }}>{hoverRow.date} · {hoverRow.dog_name}</div>
                <div>抓挠：<b>{hoverRow.scratch_count}</b> 次 · 总时长 <b>{hoverRow.scratch_duration_s}s</b></div>
                <div>频次：<b>{hoverRow.rate_per_hour ?? "-"}</b> 次/h · 最长单次 <b>{hoverRow.max_scratch_duration_s}s</b></div>
                <div style={{ opacity: 0.7 }}>佩戴 {hoverRow.wear_hours}h · 夜间(22-06) {hoverRow.night_count} 次</div>
              </div>
            )}
          </div>
        </Card>
      )}

      {/* 4. 每日明细表 */}
      <Card size="small" title={<span style={{ fontSize: 13 }}>{activeBaseline ? `${activeBaseline.dog_name} · ` : ""}每日数据明细</span>} styles={{ body: { padding: "0 0 4px 0" } }}>
        <Table
          size="small"
          rowKey={(r) => `${r.date}_${r.dog_key}`}
          dataSource={[...dogRows].reverse()}
          pagination={{ pageSize: 12, hideOnSinglePage: true, size: "small" }}
          columns={[
            { title: "日期", dataIndex: "date", width: 110, sorter: (a, b) => a.date.localeCompare(b.date) },
            { title: "抓挠次数", dataIndex: "scratch_count", width: 90, sorter: (a, b) => a.scratch_count - b.scratch_count, render: (v: number) => <b>{v} 次</b> },
            { title: "抓挠总时长", dataIndex: "scratch_duration_s", width: 100, sorter: (a, b) => a.scratch_duration_s - b.scratch_duration_s, render: (v: number) => `${Math.round(v)}s` },
            {
              title: "每小时抓挠",
              dataIndex: "rate_per_hour",
              width: 110,
              sorter: (a, b) => (a.rate_per_hour ?? -1) - (b.rate_per_hour ?? -1),
              render: (v: number | null) => {
                if (v == null) return <Text type="secondary">-</Text>;
                const c = v >= gb.healthy_ref_rate_per_hour * 2 ? "#ff7875" : v >= gb.healthy_ref_rate_per_hour ? "#faad14" : "#95de64";
                return <span style={{ color: c, fontWeight: 600 }}>{v} 次/h</span>;
              },
            },
            { title: "最长单次", dataIndex: "max_scratch_duration_s", width: 95, sorter: (a, b) => a.max_scratch_duration_s - b.max_scratch_duration_s, render: (v: number) => `${v}s` },
            { title: "夜间(22-06)", dataIndex: "night_count", width: 100, sorter: (a, b) => a.night_count - b.night_count, render: (v: number) => `${v} 次` },
            { title: "有效佩戴", dataIndex: "wear_hours", width: 95, sorter: (a, b) => a.wear_hours - b.wear_hours, render: (v: number) => `${v}h` },
            {
              title: "操作",
              width: 85,
              render: (_: unknown, r: ItchDailyRow) => (
                <Tooltip title="跳回该日期该狗狗查看事件明细与视频">
                  <a onClick={() => onJumpDayDog?.(r.date, r.dog_key)}>看明细</a>
                </Tooltip>
              ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
