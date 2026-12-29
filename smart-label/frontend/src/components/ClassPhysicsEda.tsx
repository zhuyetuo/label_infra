import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Empty,
  Row,
  Segmented,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import {
  ExperimentOutlined,
  ReloadOutlined,
  SwapOutlined,
} from "@ant-design/icons";
import request, { errMsg } from "@/utils/request";

const { Text, Title } = Typography;

interface StatSummary {
  med: number;
  p25: number;
  p75: number;
  mean: number;
  std: number;
}

interface FeatureMeta {
  key: string;
  label: string;
  unit: string;
  scale?: number;
  desc: string;
}

interface ExampleSeg {
  task_id: number | null;
  sample_code: string;
  dataset: string;
  start: string;
  end: string;
  dur_s: number;
  acc_rms: number;
  gyro_rms: number;
  dom_f_acc: number;
  dom_f_gyro: number;
  r_wk_a: number;
  r_sc_g: number;
}

interface ScatterPoint {
  task_id: number | null;
  sample_code: string;
  start: string;
  end: string;
  [feat: string]: number | string | null;
}

interface ClassEdaRow {
  label: string;
  total_segments: number;
  sampled_segments: number;
  stats: Record<string, StatSummary>;
  psd_acc: number[];
  psd_gyro: number[];
  examples: ExampleSeg[];
  points?: ScatterPoint[];
}

interface EdaResponse {
  datasets: string[];
  max_per_class: number;
  freq_grid: number[];
  feature_meta: FeatureMeta[];
  classes: ClassEdaRow[];
  generated_at: string;
}

const DATASET_ZH: Record<string, string> = {
  pool_blw_core_50hz: "博朗旺·中大犬核心主池",
  pool_blw_eat_50hz: "博朗旺·进食负例",
  pool_blw_drink_50hz: "博朗旺·饮水负例",
  pool_blw_chew_50hz: "博朗旺·啃负例",
  pool_blw_lick_50hz: "博朗旺·舔负例",
  pool_blw_shake_50hz: "博朗旺·甩头抖身负例",
  pool_sz_small_50hz: "深圳雷诺·小型犬",
  pool_sz_medlarge_50hz: "深圳雷诺·中大型犬",
  pool_yp_small_50hz: "影棚·小型犬",
  pool_yp_medlarge_50hz: "影棚·中大型犬",
  ds_old_0811_0827: "早期影棚·0811-0827",
  ds_old_0828: "早期影棚·0828",
};

const PRESETS: Array<{ label: string; datasets: string[] }> = [
  { label: "影棚小型犬", datasets: ["pool_yp_small_50hz"] },
  {
    label: "博朗旺中大犬全套(含5类负例)",
    datasets: [
      "pool_blw_core_50hz",
      "pool_blw_eat_50hz",
      "pool_blw_drink_50hz",
      "pool_blw_chew_50hz",
      "pool_blw_lick_50hz",
      "pool_blw_shake_50hz",
    ],
  },
  { label: "深圳小型犬", datasets: ["pool_sz_small_50hz"] },
  {
    label: "全场景核心池",
    datasets: [
      "pool_blw_core_50hz",
      "pool_yp_small_50hz",
      "pool_yp_medlarge_50hz",
      "pool_sz_small_50hz",
      "pool_sz_medlarge_50hz",
    ],
  },
];

const CLS_COLORS: Record<string, string> = {
  "抓挠": "#ff4d4f",
  "活动": "#faad14",
  "静止/休息": "#52c41a",
  "甩头/抖身": "#eb2f96",
  "舔": "#13c2c2",
  "啃": "#722ed1",
  "进食": "#1677ff",
  "饮水": "#2f54eb",
  "吠叫": "#fa8c16",
  "未佩戴": "#8c8c8c",
};

const BANDS = [
  { f0: 0.5, f1: 1.0, label: "姿态低频", color: "rgba(140,140,140,0.10)" },
  { f0: 1.0, f1: 3.2, label: "步频带(走/跑/跳)", color: "rgba(250,173,20,0.10)" },
  { f0: 3.5, f1: 7.5, label: "抓挠主频带", color: "rgba(255,77,79,0.11)" },
  { f0: 7.5, f1: 15.0, label: "高频抖动/甩头", color: "rgba(114,46,209,0.08)" },
];

const GYRO_KEYS = new Set(["gyro_rms", "g_a_ratio", "dom_f_gyro", "r_sc_g"]);

function fmtVal(val: number, meta: FeatureMeta): string {
  const sc = meta.scale ?? 1;
  const v = val * sc;
  if (meta.unit === "%") return `${v.toFixed(1)}%`;
  if (meta.unit === "°/s" || meta.unit === "°/s/g" || meta.unit === "°") return `${v.toFixed(1)}${meta.unit}`;
  if (meta.unit === "g" || meta.unit === "Hz" || meta.unit === "s") return `${v.toFixed(2)}${meta.unit}`;
  return v.toFixed(2);
}

export default function ClassPhysicsEda({
  availableDatasets = [],
  onOpenTask,
}: {
  availableDatasets?: string[];
  onOpenTask?: (taskId: number) => void;
}) {
  const [selectedDs, setSelectedDs] = useState<string[]>(["pool_yp_small_50hz"]);
  const [maxPerClass, setMaxPerClass] = useState<number>(60);
  const [loading, setLoading] = useState(false);
  const [eda, setEda] = useState<EdaResponse | null>(null);

  const [sensorMode, setSensorMode] = useState<"acc3" | "imu6">("acc3");
  const [psdMode, setPsdMode] = useState<"acc" | "gyro">("acc");
  const [checkedClasses, setCheckedClasses] = useState<string[]>(["抓挠", "活动", "舔", "啃", "甩头/抖身"]);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [scatterX, setScatterX] = useState<string>("r_wk_a");
  const [scatterY, setScatterY] = useState<string>("r_sc_a");

  const handleSensorModeChange = (m: "acc3" | "imu6") => {
    setSensorMode(m);
    if (m === "acc3") {
      setPsdMode("acc");
      if (GYRO_KEYS.has(scatterX)) setScatterX("r_wk_a");
      if (GYRO_KEYS.has(scatterY)) setScatterY("r_sc_a");
    } else {
      if (scatterX === "r_wk_a" && scatterY === "r_sc_a") {
        setScatterY("r_sc_g");
      }
    }
  };
  const [hoverPt, setHoverPt] = useState<{ cls: string; pt: ScatterPoint } | null>(null);

  const [pairA, setPairA] = useState<string>("抓挠");
  const [pairB, setPairB] = useState<string>("活动");

  const dsOptions = useMemo(() => {
    const names = Array.from(new Set([...Object.keys(DATASET_ZH), ...availableDatasets]))
      .filter((n) => !n.startsWith("pub_") && !n.startsWith("pool_latest_"));
    return names.map((n) => ({
      value: n,
      label: DATASET_ZH[n] ? `${DATASET_ZH[n]}（${n}）` : n,
    }));
  }, [availableDatasets]);

  const runAnalysis = async (dsList: string[] = selectedDs, cap: number = maxPerClass, refresh = false) => {
    if (!dsList.length) {
      message.warning("请至少选择一个训练数据集");
      return;
    }
    setLoading(true);
    try {
      const res = await request.get<never, EdaResponse>("/model-versions/class-eda", {
        params: {
          datasets: dsList.join(","),
          max_per_class: cap,
          refresh,
        },
        timeout: 120_000,
      });
      setEda(res);
      const avail = res.classes.map((c) => c.label);
      setCheckedClasses((prev) => {
        const kept = prev.filter((x) => avail.includes(x));
        return kept.length >= 2 ? kept : avail.slice(0, Math.min(5, avail.length));
      });
      if (!avail.includes(pairA) && avail[0]) setPairA(avail[0]);
      if (!avail.includes(pairB) && avail[1]) setPairB(avail[1]);
    } catch (e) {
      message.error(`物理特性分析失败：${errMsg(e)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void runAnalysis(["pool_yp_small_50hz"], 60, false);
  }, []);

  const activeFeatures = useMemo(() => {
    const all = eda?.feature_meta ?? [];
    return sensorMode === "acc3" ? all.filter((m) => !GYRO_KEYS.has(m.key)) : all;
  }, [eda, sensorMode]);

  // Pairwise comparison between pairA and pairB
  const pairDiff = useMemo(() => {
    if (!eda) return null;
    const rowA = eda.classes.find((c) => c.label === pairA);
    const rowB = eda.classes.find((c) => c.label === pairB);
    if (!rowA || !rowB || pairA === pairB) return null;

    const scored = activeFeatures.map((meta) => {
      const sa = rowA.stats[meta.key];
      const sb = rowB.stats[meta.key];
      if (!sa || !sb) return null;
      const pooledStd = Math.sqrt((sa.std * sa.std + sb.std * sb.std) / 2) + 1e-6;
      const cohenD = Math.abs(sa.mean - sb.mean) / pooledStd;
      // Also check IQR separation
      const iqrA = Math.max(sa.p75 - sa.p25, 1e-6);
      const iqrB = Math.max(sb.p75 - sb.p25, 1e-6);
      const medSep = Math.abs(sa.med - sb.med) / ((iqrA + iqrB) / 2);
      const score = Number((0.5 * cohenD + 0.5 * Math.min(medSep, 5)).toFixed(2));
      const lo = Math.min(sa.p25, sb.p25);
      const hi = Math.max(sa.p75, sb.p75);
      return { meta, sa, sb, score, lo, hi };
    }).filter((x): x is NonNullable<typeof x> => Boolean(x));

    const sortedDesc = [...scored].sort((a, b) => b.score - a.score);
    const topDiff = sortedDesc.slice(0, 5);
    const topSim = [...scored].sort((a, b) => a.score - b.score).slice(0, 3);
    return { rowA, rowB, topDiff, topSim };
  }, [eda, activeFeatures, pairA, pairB]);

  // SVG spectrum chart geometry
  const chartGeom = useMemo(() => {
    if (!eda || !eda.freq_grid.length) return null;
    const W = 1440;
    const H = 310;
    const padL = 52;
    const padR = 16;
    const padT = 22;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const fMin = eda.freq_grid[0];
    const fMax = eda.freq_grid[eda.freq_grid.length - 1];

    const activeRows = eda.classes.filter((c) => checkedClasses.includes(c.label));
    let yMax = 0.05;
    for (const r of activeRows) {
      const arr = psdMode === "acc" ? r.psd_acc : r.psd_gyro;
      for (const v of arr) if (v > yMax) yMax = v;
    }
    yMax = Math.ceil(yMax * 100 * 1.12) / 100;

    const xOf = (f: number) => padL + ((f - fMin) / (fMax - fMin)) * plotW;
    const yOf = (v: number) => padT + plotH - (v / yMax) * plotH;

    return { W, H, padL, padR, padT, padB, plotW, plotH, fMin, fMax, yMax, xOf, yOf, activeRows };
  }, [eda, checkedClasses, psdMode]);

  const scatterGeom = useMemo(() => {
    if (!eda) return null;
    const metaMap = new Map(eda.feature_meta.map((m) => [m.key, m]));
    const mx = metaMap.get(scatterX);
    const my = metaMap.get(scatterY);
    if (!mx || !my) return null;
    const W = 1440;
    const H = 360;
    const padL = 62;
    const padR = 20;
    const padT = 18;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const activeRows = eda.classes.filter((c) => checkedClasses.includes(c.label));
    const allPts: Array<{ cls: string; pt: ScatterPoint; x: number; y: number }> = [];
    for (const r of activeRows) {
      for (const pt of r.points ?? []) {
        const xv = Number(pt[scatterX]);
        const yv = Number(pt[scatterY]);
        if (Number.isFinite(xv) && Number.isFinite(yv)) {
          allPts.push({ cls: r.label, pt, x: xv, y: yv });
        }
      }
    }
    if (!allPts.length) return { W, H, padL, padR, padT, padB, plotW, plotH, mx, my, xMin: 0, xMax: 1, yMin: 0, yMax: 1, xOf: () => padL, yOf: () => padT, allPts };

    // Use p98 upper bound so 1 extreme outlier doesn't squash the whole scatter plot
    const xs = allPts.map((d) => d.x).sort((a, b) => a - b);
    const ys = allPts.map((d) => d.y).sort((a, b) => a - b);
    const xMin = Math.min(0, xs[0]);
    const yMin = Math.min(0, ys[0]);
    const xMax = Math.max(xs[Math.min(xs.length - 1, Math.floor(xs.length * 0.98))] * 1.08, xMin + 1e-4);
    const yMax = Math.max(ys[Math.min(ys.length - 1, Math.floor(ys.length * 0.98))] * 1.08, yMin + 1e-4);

    const xOf = (v: number) => padL + (Math.max(0, Math.min(1, (v - xMin) / (xMax - xMin)))) * plotW;
    const yOf = (v: number) => padT + plotH - (Math.max(0, Math.min(1, (v - yMin) / (yMax - yMin)))) * plotH;
    return { W, H, padL, padR, padT, padB, plotW, plotH, mx, my, xMin, xMax, yMin, yMax, xOf, yOf, allPts };
  }, [eda, checkedClasses, scatterX, scatterY]);

  const tableCols = useMemo(() => {
    const allKeys = [
      "dur_s", "acc_rms", "gyro_rms", "dom_f_acc", "dom_f_gyro",
      "r_wk_a", "r_sc_a", "r_sc_g", "narrow_a", "ac_peak", "g_shift", "kurt",
    ];
    const pickKeys = sensorMode === "acc3" ? allKeys.filter((k) => !GYRO_KEYS.has(k)) : allKeys;
    const metaMap = new Map((eda?.feature_meta ?? []).map((m) => [m.key, m]));
    return [
      {
        title: "类别",
        dataIndex: "label",
        fixed: "left" as const,
        width: 112,
        render: (lb: string, r: ClassEdaRow) => (
          <Space direction="vertical" size={0}>
            <Tag color={CLS_COLORS[lb] || "blue"} style={{ margin: 0, fontWeight: 600 }}>{lb}</Tag>
            <Text type="secondary" style={{ fontSize: 11 }}>{r.sampled_segments}/{r.total_segments}段</Text>
          </Space>
        ),
      },
      ...pickKeys.map((k) => {
        const meta = metaMap.get(k);
        return {
          title: (
            <Tooltip title={meta?.desc}>
              <span style={{ cursor: "help", fontSize: 12 }}>{meta?.label || k}</span>
            </Tooltip>
          ),
          key: k,
          width: 108,
          sorter: (a: ClassEdaRow, b: ClassEdaRow) => (a.stats[k]?.med ?? 0) - (b.stats[k]?.med ?? 0),
          render: (_: unknown, r: ClassEdaRow) => {
            const st = r.stats[k];
            if (!st || !meta) return "—";
            const highlight =
              (k === "r_wk_a" && st.med >= 0.12) ||
              (k === "r_sc_g" && st.med >= 0.40) ||
              (k === "gyro_rms" && st.med >= 150);
            return (
              <Tooltip title={`P25–P75: ${fmtVal(st.p25, meta)} ～ ${fmtVal(st.p75, meta)} | 均值: ${fmtVal(st.mean, meta)}`}>
                <div style={{ lineHeight: 1.25 }}>
                  <Text strong={highlight} style={{ fontSize: 12, color: highlight ? "#faad14" : undefined }}>
                    {fmtVal(st.med, meta)}
                  </Text>
                  <div style={{ fontSize: 10, opacity: 0.6 }}>
                    {fmtVal(st.p25, meta)}~{fmtVal(st.p75, meta)}
                  </div>
                </div>
              </Tooltip>
            );
          },
        };
      }),
    ];
  }, [eda, sensorMode]);

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      {/* 顶部控制栏 */}
      <Card size="small">
        <Space direction="vertical" size={10} style={{ width: "100%" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <Space size={8} wrap>
              <ExperimentOutlined style={{ color: "#722ed1", fontSize: 16 }} />
              <Title level={5} style={{ margin: 0 }}>类别物理特性 & 频谱 EDA 分析</Title>
              <Tag color={sensorMode === "acc3" ? "cyan" : "purple"}>
                {sensorMode === "acc3" ? "3 轴纯加速度计 · 端侧视角" : "6 轴含陀螺仪 · 服务端/蒸馏视角"}
              </Tag>
              {eda?.generated_at && (
                <Text type="secondary" style={{ fontSize: 12 }}>统计时间：{eda.generated_at}</Text>
              )}
            </Space>
            <Space size={6} wrap>
              {PRESETS.map((pr) => (
                <Button
                  key={pr.label}
                  size="small"
                  onClick={() => {
                    setSelectedDs(pr.datasets);
                    void runAnalysis(pr.datasets, maxPerClass, false);
                  }}
                >
                  {pr.label}
                </Button>
              ))}
            </Space>
          </div>
          <Space size={8} wrap>
            <Select
              mode="multiple"
              size="small"
              style={{ minWidth: 380, maxWidth: 640 }}
              placeholder="选择要分析的训练数据集（可多选）"
              value={selectedDs}
              onChange={setSelectedDs}
              options={dsOptions}
              maxTagCount={3}
            />
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>每类抽样：</Text>
              <Select
                size="small"
                style={{ width: 92 }}
                value={maxPerClass}
                onChange={setMaxPerClass}
                options={[
                  { value: 40, label: "40 段" },
                  { value: 60, label: "60 段" },
                  { value: 100, label: "100 段" },
                ]}
              />
            </Space>
            <Button
              size="small"
              type="primary"
              loading={loading}
              onClick={() => void runAnalysis(selectedDs, maxPerClass, false)}
            >
              开始分析
            </Button>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => void runAnalysis(selectedDs, maxPerClass, true)}
            >
              强制重算
            </Button>
            <Tooltip title="端侧硬件仅有 3 轴加速度计（默认）；服务端辅助标注与教师模型蒸馏可使用 6 轴（含陀螺仪）">
              <Segmented
                size="small"
                value={sensorMode}
                onChange={(v) => handleSensorModeChange(v as "acc3" | "imu6")}
                options={[
                  { label: "3轴·仅加速度 (端侧)", value: "acc3" },
                  { label: "6轴·含陀螺仪 (服务端)", value: "imu6" },
                ]}
              />
            </Tooltip>
          </Space>
        </Space>
      </Card>

      <Spin spinning={loading} tip="正在从原始 6 轴 IMU 波形提取频谱与物理特征（首次约 3–8 秒，之后秒开）...">
        {!eda || eda.classes.length === 0 ? (
          <Card size="small">
            <Empty description="请选择训练数据集并点击「开始分析」" />
          </Card>
        ) : (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            {/* 1. 多类别频谱指纹叠加图 */}
            <Card
              size="small"
              title="1. 多类别频谱指纹叠加对比（0.5 – 15 Hz 平均归一化功率谱）"
              extra={
                sensorMode === "acc3" ? (
                  <Tag color="cyan" style={{ margin: 0 }}>仅加速度频谱 (3轴端侧)</Tag>
                ) : (
                  <Segmented
                    size="small"
                    value={psdMode}
                    onChange={(v) => setPsdMode(v as "acc" | "gyro")}
                    options={[
                      { label: "加速度频谱 (Acc)", value: "acc" },
                      { label: "陀螺仪频谱 (Gyro)", value: "gyro" },
                    ]}
                  />
                )
              }
            >
              <Space direction="vertical" size={8} style={{ width: "100%" }}>
                <Space size={8} wrap>
                  <Text type="secondary" style={{ fontSize: 12 }}>叠加显示类别：</Text>
                  {eda.classes.map((c) => {
                    const on = checkedClasses.includes(c.label);
                    return (
                      <Checkbox
                        key={c.label}
                        checked={on}
                        onChange={(e) => {
                          if (e.target.checked) setCheckedClasses((p) => [...p, c.label]);
                          else setCheckedClasses((p) => p.filter((x) => x !== c.label));
                        }}
                      >
                        <span style={{ color: CLS_COLORS[c.label] || "#fff", fontWeight: on ? 600 : 400, fontSize: 12 }}>
                          ● {c.label}
                        </span>
                      </Checkbox>
                    );
                  })}
                </Space>

                {chartGeom && (
                  <div style={{ width: "100%", overflowX: "auto" }}>
                    <svg
                      viewBox={`0 0 ${chartGeom.W} ${chartGeom.H}`}
                      style={{ width: "100%", height: "auto", display: "block", userSelect: "none" }}
                      onMouseLeave={() => setHoverIdx(null)}
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const rx = ((e.clientX - rect.left) / rect.width) * chartGeom.W;
                        const frac = (rx - chartGeom.padL) / chartGeom.plotW;
                        const idx = Math.round(frac * (eda.freq_grid.length - 1));
                        if (idx >= 0 && idx < eda.freq_grid.length) setHoverIdx(idx);
                      }}
                    >
                      {/* Shaded physical frequency bands */}
                      {BANDS.map((b) => {
                        const x0 = chartGeom.xOf(b.f0);
                        const x1 = chartGeom.xOf(b.f1);
                        return (
                          <g key={b.label}>
                            <rect
                              x={x0}
                              y={chartGeom.padT}
                              width={Math.max(1, x1 - x0)}
                              height={chartGeom.plotH}
                              fill={b.color}
                            />
                            <text
                              x={(x0 + x1) / 2}
                              y={chartGeom.padT + 12}
                              textAnchor="middle"
                              fill="rgba(255,255,255,0.65)"
                              fontSize={11}
                            >
                              {b.label}
                            </text>
                          </g>
                        );
                      })}

                      {/* Horizontal grid */}
                      {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                        const v = chartGeom.yMax * t;
                        const y = chartGeom.yOf(v);
                        return (
                          <g key={t}>
                            <line
                              x1={chartGeom.padL}
                              x2={chartGeom.W - chartGeom.padR}
                              y1={y}
                              y2={y}
                              stroke="rgba(255,255,255,0.08)"
                            />
                            <text x={chartGeom.padL - 6} y={y + 3} textAnchor="end" fill="rgba(255,255,255,0.5)" fontSize={11}>
                              {(v * 100).toFixed(0)}%
                            </text>
                          </g>
                        );
                      })}

                      {/* X axis ticks */}
                      {[1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15].map((f) => {
                        const x = chartGeom.xOf(f);
                        return (
                          <g key={f}>
                            <line
                              x1={x}
                              x2={x}
                              y1={chartGeom.padT + chartGeom.plotH}
                              y2={chartGeom.padT + chartGeom.plotH + 4}
                              stroke="rgba(255,255,255,0.3)"
                            />
                            <text
                              x={x}
                              y={chartGeom.H - 8}
                              textAnchor="middle"
                              fill="rgba(255,255,255,0.55)"
                              fontSize={11}
                            >
                              {f}Hz
                            </text>
                          </g>
                        );
                      })}

                      {/* Curves */}
                      {chartGeom.activeRows.map((r) => {
                        const arr = psdMode === "acc" ? r.psd_acc : r.psd_gyro;
                        const pts = eda.freq_grid
                          .map((f, i) => `${chartGeom.xOf(f).toFixed(1)},${chartGeom.yOf(arr[i] || 0).toFixed(1)}`)
                          .join(" ");
                        return (
                          <polyline
                            key={r.label}
                            fill="none"
                            stroke={CLS_COLORS[r.label] || "#1677ff"}
                            strokeWidth={r.label === "抓挠" ? 2.6 : 1.9}
                            opacity={0.92}
                            points={pts}
                          />
                        );
                      })}

                      {/* Hover crosshair */}
                      {hoverIdx !== null && (
                        <line
                          x1={chartGeom.xOf(eda.freq_grid[hoverIdx])}
                          x2={chartGeom.xOf(eda.freq_grid[hoverIdx])}
                          y1={chartGeom.padT}
                          y2={chartGeom.padT + chartGeom.plotH}
                          stroke="rgba(255,255,255,0.45)"
                          strokeDasharray="3 3"
                        />
                      )}
                    </svg>
                    {hoverIdx !== null && (
                      <div style={{ fontSize: 12, marginTop: 4, display: "flex", gap: 12, flexWrap: "wrap" }}>
                        <Text strong>频率 {eda.freq_grid[hoverIdx].toFixed(2)} Hz：</Text>
                        {chartGeom.activeRows.map((r) => {
                          const arr = psdMode === "acc" ? r.psd_acc : r.psd_gyro;
                          return (
                            <span key={r.label} style={{ color: CLS_COLORS[r.label] || "#fff" }}>
                              {r.label} {((arr[hoverIdx] || 0) * 100).toFixed(2)}%
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </Space>
            </Card>

            {/* 2. 二维特征散点聚类图（点击任意点直达工作台复核） */}
            <Card
              size="small"
              title="2. 二维特征散点聚类图（每个点 = 一段真实样本，点击任意点直达工作台复核异常/边界样本）"
              extra={
                sensorMode === "acc3" ? (
                  <Space size={6} wrap>
                    <Button size="small" onClick={() => { setScatterX("r_wk_a"); setScatterY("r_sc_a"); }}>
                      步频带 × 抓挠带
                    </Button>
                    <Button size="small" onClick={() => { setScatterX("acc_rms"); setScatterY("dom_f_acc"); }}>
                      加速度强度 × 主频
                    </Button>
                    <Button size="small" onClick={() => { setScatterX("dur_s"); setScatterY("acc_rms"); }}>
                      时长 × 加速度强度
                    </Button>
                    <Button size="small" onClick={() => { setScatterX("narrow_a"); setScatterY("ac_peak"); }}>
                      窄带纯度 × 周期自相关
                    </Button>
                  </Space>
                ) : (
                  <Space size={6} wrap>
                    <Button size="small" onClick={() => { setScatterX("r_wk_a"); setScatterY("r_sc_g"); }}>
                      步频带 × 陀螺抓挠带
                    </Button>
                    <Button size="small" onClick={() => { setScatterX("acc_rms"); setScatterY("gyro_rms"); }}>
                      加速度 × 陀螺强度
                    </Button>
                    <Button size="small" onClick={() => { setScatterX("dur_s"); setScatterY("gyro_rms"); }}>
                      时长 × 陀螺强度
                    </Button>
                    <Button size="small" onClick={() => { setScatterX("dom_f_acc"); setScatterY("dom_f_gyro"); }}>
                      加速度主频 × 陀螺主频
                    </Button>
                  </Space>
                )
              }
            >
              <Space direction="vertical" size={8} style={{ width: "100%" }}>
                <Space size={8} wrap>
                  <Text type="secondary" style={{ fontSize: 12 }}>横轴 X：</Text>
                  <Select
                    size="small"
                    style={{ width: 185 }}
                    value={scatterX}
                    onChange={setScatterX}
                    options={activeFeatures.map((m) => ({ value: m.key, label: m.label }))}
                  />
                  <Text type="secondary" style={{ fontSize: 12 }}>纵轴 Y：</Text>
                  <Select
                    size="small"
                    style={{ width: 185 }}
                    value={scatterY}
                    onChange={setScatterY}
                    options={activeFeatures.map((m) => ({ value: m.key, label: m.label }))}
                  />
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    （与上方频谱图共用类别勾选；共 {scatterGeom?.allPts.length ?? 0} 个点）
                  </Text>
                </Space>

                {scatterGeom && scatterGeom.allPts.length > 0 ? (
                  <div style={{ width: "100%", overflowX: "auto" }}>
                    <svg
                      viewBox={`0 0 ${scatterGeom.W} ${scatterGeom.H}`}
                      style={{ width: "100%", height: "auto", display: "block", userSelect: "none" }}
                      onMouseLeave={() => setHoverPt(null)}
                    >
                      {/* Grid lines */}
                      {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                        const yv = scatterGeom.yMin + (scatterGeom.yMax - scatterGeom.yMin) * t;
                        const y = scatterGeom.yOf(yv);
                        const xv = scatterGeom.xMin + (scatterGeom.xMax - scatterGeom.xMin) * t;
                        const x = scatterGeom.xOf(xv);
                        return (
                          <g key={t}>
                            <line
                              x1={scatterGeom.padL}
                              x2={scatterGeom.W - scatterGeom.padR}
                              y1={y}
                              y2={y}
                              stroke="rgba(255,255,255,0.08)"
                            />
                            <text x={scatterGeom.padL - 6} y={y + 3} textAnchor="end" fill="rgba(255,255,255,0.55)" fontSize={11}>
                              {fmtVal(yv, scatterGeom.my)}
                            </text>
                            <line
                              x1={x}
                              x2={x}
                              y1={scatterGeom.padT}
                              y2={scatterGeom.padT + scatterGeom.plotH}
                              stroke="rgba(255,255,255,0.06)"
                            />
                            <text
                              x={x}
                              y={scatterGeom.H - 12}
                              textAnchor="middle"
                              fill="rgba(255,255,255,0.55)"
                              fontSize={11}
                            >
                              {fmtVal(xv, scatterGeom.mx)}
                            </text>
                          </g>
                        );
                      })}

                      {/* Highlight 3-axis scratch reference region when viewing r_wk_a x r_sc_a */}
                      {scatterX === "r_wk_a" && scatterY === "r_sc_a" && (
                        <g>
                          <rect
                            x={scatterGeom.xOf(0)}
                            y={scatterGeom.yOf(scatterGeom.yMax)}
                            width={Math.max(1, scatterGeom.xOf(0.12) - scatterGeom.xOf(0))}
                            height={Math.max(1, scatterGeom.yOf(0.30) - scatterGeom.yOf(scatterGeom.yMax))}
                            fill="rgba(19,194,194,0.08)"
                            stroke="rgba(19,194,194,0.45)"
                            strokeDasharray="4 3"
                          />
                          <text
                            x={scatterGeom.xOf(0) + 6}
                            y={scatterGeom.padT + 15}
                            textAnchor="start"
                            fill="#5cdbd3"
                            fontSize={11}
                          >
                            3轴抓挠集中参考区 (步频&lt;12%, 加速度抓挠带≥30%)
                          </text>
                        </g>
                      )}

                      {/* Highlight 6-axis physics gate region when viewing r_wk_a x r_sc_g */}
                      {scatterX === "r_wk_a" && scatterY === "r_sc_g" && (
                        <g>
                          <rect
                            x={scatterGeom.xOf(0)}
                            y={scatterGeom.yOf(scatterGeom.yMax)}
                            width={Math.max(1, scatterGeom.xOf(0.12) - scatterGeom.xOf(0))}
                            height={Math.max(1, scatterGeom.yOf(0.25) - scatterGeom.yOf(scatterGeom.yMax))}
                            fill="rgba(82,196,26,0.08)"
                            stroke="rgba(82,196,26,0.45)"
                            strokeDasharray="4 3"
                          />
                          <text
                            x={scatterGeom.xOf(0) + 6}
                            y={scatterGeom.padT + 15}
                            textAnchor="start"
                            fill="#95de64"
                            fontSize={11}
                          >
                            6轴抓挠门控通过区 (步频&lt;12%, 陀螺抓挠带≥25%)
                          </text>
                        </g>
                      )}

                      {/* Dots */}
                      {scatterGeom.allPts.map((d, idx) => {
                        const cx = scatterGeom.xOf(d.x);
                        const cy = scatterGeom.yOf(d.y);
                        const isHov = hoverPt?.pt === d.pt;
                        return (
                          <circle
                            key={idx}
                            cx={cx}
                            cy={cy}
                            r={isHov ? 7.5 : 4.6}
                            fill={CLS_COLORS[d.cls] || "#1677ff"}
                            fillOpacity={isHov ? 1 : 0.72}
                            stroke={isHov ? "#fff" : "rgba(0,0,0,0.4)"}
                            strokeWidth={isHov ? 1.8 : 0.6}
                            style={{ cursor: d.pt.task_id ? "pointer" : "default" }}
                            onMouseEnter={() => setHoverPt({ cls: d.cls, pt: d.pt })}
                            onClick={() => {
                              if (d.pt.task_id) {
                                if (onOpenTask) onOpenTask(d.pt.task_id);
                                else window.open(`/projects?task=${d.pt.task_id}`, "_blank");
                              }
                            }}
                          />
                        );
                      })}
                    </svg>
                    <div style={{ minHeight: 22, fontSize: 12, marginTop: 4 }}>
                      {hoverPt ? (
                        <Space size={10} wrap>
                          <Tag color={CLS_COLORS[hoverPt.cls] || "blue"} style={{ margin: 0 }}>{hoverPt.cls}</Tag>
                          <Text strong>{hoverPt.pt.sample_code || `任务 #${hoverPt.pt.task_id}`}</Text>
                          <Text type="secondary">
                            {String(hoverPt.pt.start || "").slice(11, 19)}~{String(hoverPt.pt.end || "").slice(11, 19)}
                          </Text>
                          <span>
                            {scatterGeom.mx.label}: <b>{fmtVal(Number(hoverPt.pt[scatterX] ?? 0), scatterGeom.mx)}</b>
                          </span>
                          <span>
                            {scatterGeom.my.label}: <b>{fmtVal(Number(hoverPt.pt[scatterY] ?? 0), scatterGeom.my)}</b>
                          </span>
                          {hoverPt.pt.task_id && <Text type="secondary">（点击圆点直达工作台）</Text>}
                        </Space>
                      ) : (
                        <Text type="secondary">鼠标悬停圆点查看该样本详情，点击圆点直接跳工作台看视频与波形</Text>
                      )}
                    </div>
                  </div>
                ) : (
                  <Empty description="暂无散点数据（请点击上方「强制重算」刷新缓存）" />
                )}
              </Space>
            </Card>

            {/* 3. 两两易混淆行为对比（不同点 vs 相同点） */}
            <Card
              size="small"
              title="3. 两两行为物理对比（找出最能分开的特征 & 最易混淆的相似点）"
              extra={
                <Space size={6}>
                  <Select
                    size="small"
                    style={{ width: 120 }}
                    value={pairA}
                    onChange={setPairA}
                    options={eda.classes.map((c) => ({ value: c.label, label: c.label }))}
                  />
                  <Button
                    size="small"
                    icon={<SwapOutlined />}
                    onClick={() => {
                      const tmp = pairA;
                      setPairA(pairB);
                      setPairB(tmp);
                    }}
                  />
                  <Select
                    size="small"
                    style={{ width: 120 }}
                    value={pairB}
                    onChange={setPairB}
                    options={eda.classes.map((c) => ({ value: c.label, label: c.label }))}
                  />
                </Space>
              }
            >
              {!pairDiff ? (
                <Alert type="info" message="请选择两个不同的类别进行对比" />
              ) : (
                <Row gutter={[16, 12]}>
                  <Col xs={24} lg={15}>
                    <Text strong style={{ display: "block", marginBottom: 8, color: "#52c41a" }}>
                      🟢 最能区分「{pairA}」与「{pairB}」的 Top 5 物理特征（按区分度排序）
                    </Text>
                    <Space direction="vertical" size={8} style={{ width: "100%" }}>
                      {pairDiff.topDiff.map(({ meta, sa, sb, score, lo, hi }) => {
                        const span = Math.max(hi - lo, 1e-6);
                        const pct = (v: number) => Math.max(0, Math.min(100, ((v - lo) / span) * 100));
                        return (
                          <div
                            key={meta.key}
                            style={{
                              padding: "6px 10px",
                              borderRadius: 6,
                              background: "rgba(255,255,255,0.03)",
                              border: "1px solid rgba(255,255,255,0.08)",
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
                              <Tooltip title={meta.desc}>
                                <Text strong style={{ cursor: "help" }}>{meta.label}</Text>
                              </Tooltip>
                              <Space size={10}>
                                <span style={{ color: CLS_COLORS[pairA] || "#ff4d4f" }}>
                                  {pairA}: <b>{fmtVal(sa.med, meta)}</b> ({fmtVal(sa.p25, meta)}~{fmtVal(sa.p75, meta)})
                                </span>
                                <span style={{ color: CLS_COLORS[pairB] || "#faad14" }}>
                                  {pairB}: <b>{fmtVal(sb.med, meta)}</b> ({fmtVal(sb.p25, meta)}~{fmtVal(sb.p75, meta)})
                                </span>
                                <Tag color="green" style={{ margin: 0, fontSize: 11 }}>区分度 {score}</Tag>
                              </Space>
                            </div>
                            {/* P25-P75 visual range bars */}
                            <div style={{ position: "relative", height: 14, background: "rgba(255,255,255,0.05)", borderRadius: 4 }}>
                              <div
                                style={{
                                  position: "absolute",
                                  top: 2,
                                  height: 4,
                                  left: `${pct(sa.p25)}%`,
                                  width: `${Math.max(2, pct(sa.p75) - pct(sa.p25))}%`,
                                  background: CLS_COLORS[pairA] || "#ff4d4f",
                                  borderRadius: 2,
                                }}
                              />
                              <div
                                style={{
                                  position: "absolute",
                                  top: 8,
                                  height: 4,
                                  left: `${pct(sb.p25)}%`,
                                  width: `${Math.max(2, pct(sb.p75) - pct(sb.p25))}%`,
                                  background: CLS_COLORS[pairB] || "#faad14",
                                  borderRadius: 2,
                                }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </Space>
                  </Col>
                  <Col xs={24} lg={9}>
                    <Text strong style={{ display: "block", marginBottom: 8, color: "#faad14" }}>
                      🟡 最相似 / 容易混淆的 Top 3 物理特征
                    </Text>
                    <Space direction="vertical" size={8} style={{ width: "100%" }}>
                      {pairDiff.topSim.map(({ meta, sa, sb, score }) => (
                        <div
                          key={meta.key}
                          style={{
                            padding: "8px 10px",
                            borderRadius: 6,
                            background: "rgba(250,173,20,0.06)",
                            border: "1px solid rgba(250,173,20,0.2)",
                            fontSize: 12,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 2 }}>
                            <Text strong>{meta.label}</Text>
                            <Tag color="gold" style={{ margin: 0, fontSize: 11 }}>差异仅 {score}</Tag>
                          </div>
                          <div style={{ opacity: 0.85 }}>
                            <span style={{ color: CLS_COLORS[pairA] || "#ff4d4f" }}>{pairA} {fmtVal(sa.med, meta)}</span>
                            {" vs "}
                            <span style={{ color: CLS_COLORS[pairB] || "#faad14" }}>{pairB} {fmtVal(sb.med, meta)}</span>
                          </div>
                          <div style={{ fontSize: 11, opacity: 0.65, marginTop: 2 }}>{meta.desc}</div>
                        </div>
                      ))}
                    </Space>
                  </Col>
                </Row>
              )}
            </Card>

            {/* 3. 全类别物理画像总表 */}
            <Card size="small" title="4. 全类别物理画像总表（中位数 + P25~P75 四分位区间，点击行左侧「+」看典型样本）">
              <Table
                size="small"
                rowKey="label"
                pagination={false}
                scroll={{ x: 1450 }}
                dataSource={eda.classes}
                columns={tableCols}
                expandable={{
                  expandedRowRender: (r: ClassEdaRow) => (
                    <Space direction="vertical" size={6} style={{ width: "100%" }}>
                      <Text strong style={{ fontSize: 12 }}>「{r.label}」最接近中位数的典型样本（可点击直达工作台复核波形与视频）：</Text>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        {r.examples.map((ex, idx) => (
                          <div
                            key={`${ex.task_id}-${idx}`}
                            style={{
                              padding: "6px 10px",
                              borderRadius: 6,
                              background: "rgba(255,255,255,0.04)",
                              border: "1px solid rgba(255,255,255,0.1)",
                              fontSize: 12,
                            }}
                          >
                            <div>
                              <Text strong>{ex.sample_code || `任务 #${ex.task_id}`}</Text>{" "}
                              <Text type="secondary">({ex.dur_s}s)</Text>
                            </div>
                            <div style={{ fontSize: 11, opacity: 0.75, marginTop: 2 }}>
                              {ex.start.slice(11, 19)}~{ex.end.slice(11, 19)} · Acc {ex.acc_rms}g · Gyro {ex.gyro_rms}°/s · 主频 {ex.dom_f_acc}/{ex.dom_f_gyro}Hz · 步频 {ex.r_wk_a}%
                            </div>
                            {ex.task_id && (
                              <Button
                                size="small"
                                type="link"
                                style={{ padding: 0, height: 20, fontSize: 11, marginTop: 2 }}
                                onClick={() => {
                                  if (onOpenTask) onOpenTask(ex.task_id!);
                                  else window.open(`/projects?task=${ex.task_id}`, "_blank");
                                }}
                              >
                                去工作台看视频/波形 →
                              </Button>
                            )}
                          </div>
                        ))}
                      </div>
                    </Space>
                  ),
                }}
              />
            </Card>
          </Space>
        )}
      </Spin>
    </Space>
  );
}
