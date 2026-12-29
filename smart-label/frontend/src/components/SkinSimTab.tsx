import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  InputNumber,
  Modal,
  Row,
  Segmented,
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
import {
  CheckCircleOutlined,
  ExperimentOutlined,
  EyeOutlined,
  PlayCircleOutlined,
  SlidersOutlined,
  SwapRightOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import request from "@/utils/request";
import { skinSuiteListModels, skinSuiteListSnapshots } from "@/api/skinSuite";

const { Text } = Typography;

interface CalibFeat {
  key: string;
  name: string;
  unit: string;
  real_mean: number;
  sim_mean: number;
  real_p50: number;
  sim_p50: number;
  real_p90: number;
  sim_p90: number;
  diff_pct: number;
  status: string;
}

interface CalibGrade {
  grade: string;
  real_n: number;
  sim_n: number;
  features: CalibFeat[];
}

interface ModelRow {
  model_id: string;
  name: string;
  accuracy: number;
  raw_accuracy: number;
  macro_f1: number;
  s0_fp_rate: number;
  s1_recall: number;
  s2_recall: number;
  jitter_rate_pct: number;
  avg_healthy_fp_days: number;
  avg_pushes_per_year: number;
  cm: number[][];
}

interface ArchBreakdownRow {
  model_id: string;
  name: string;
  n_dogs: number;
  accuracy: number;
  s0_fp_rate: number;
  s2_recall: number;
  avg_pushes: number;
}

interface SampleDog {
  dog_idx: number;
  dog_code: string;
  archetype: string;
  archetype_name: string;
  dog_mult: number;
  valid_days: number;
  s0_days: number;
  s1_days: number;
  s2_days: number;
  primary_acc: number;
  err_days: number;
  tag: string;
}

interface SimResult {
  sim_id: string;
  elapsed_ms: number;
  n_dogs: number;
  n_days: number;
  total_dog_days: number;
  valid_dog_days: number;
  source: string;
  archetypes: { id: string; name: string; short: string; desc: string }[];
  archetype_counts: Record<string, number>;
  calibration_review: CalibGrade[];
  model_leaderboard: ModelRow[];
  archetype_breakdown: Record<string, ArchBreakdownRow[]>;
  sample_dogs: SampleDog[];
}

interface SimDogDay {
  day: number;
  gt: string;
  off: boolean;
  wear_h: number;
  scratch_per_h: number;
  deep_night_rate: number;
  zn_rate: number;
  rest_int_rate: number;
  avg_dur_sec: number;
  ema3: number;
  rel_count: number;
  preds: Record<string, string>;
}

interface SimDogDetail {
  sim_id: string;
  dog_idx: number;
  dog_code: string;
  archetype: string;
  archetype_name: string;
  dog_mult: number;
  model_names: Record<string, string>;
  days: SimDogDay[];
}

const TIER_COLOR: Record<string, string> = {
  S0: "#22c55e",
  S1: "#f59e0b",
  S2: "#ef4444",
  断联: "#4b5563",
};

export default function SkinSimTab({ onJumpTab }: { onJumpTab?: (tab: string) => void }) {
  const [snapshots, setSnapshots] = useState<any[]>([]);
  const [models, setModels] = useState<any[]>([]);
  const [source, setSource] = useState<string>("");
  const [modelIds, setModelIds] = useState<string[]>([]);
  const [nDogs, setNDogs] = useState<number>(1000);
  const [nDays, setNDays] = useState<number>(365);
  const [mixPreset, setMixPreset] = useState<string>("normal");
  const [noiseScale, setNoiseScale] = useState<number>(0.15);
  const [dogHet, setDogHet] = useState<number>(0.25);
  const [discRate, setDiscRate] = useState<number>(0.04);
  const [s1Blur, setS1Blur] = useState<number>(0.15);
  const [antiJitter, setAntiJitter] = useState<number>(2);
  const [seed, setSeed] = useState<number>(42);

  const [running, setRunning] = useState(false);
  const [res, setRes] = useState<SimResult | null>(null);
  const [calibGrade, setCalibGrade] = useState<string>("S0");
  const [archFilter, setArchFilter] = useState<string>("ALL");

  const [dogModal, setDogModal] = useState<SimDogDetail | null>(null);
  const [dogLoading, setDogLoading] = useState(false);
  const [onlyErrDays, setOnlyErrDays] = useState(false);

  useEffect(() => {
    Promise.all([skinSuiteListSnapshots(), skinSuiteListModels()])
      .then(([snaps, mods]) => {
        const doneSnaps = (snaps || []).filter((s: any) => s.status === "done");
        setSnapshots(doneSnaps);
        if (doneSnaps.length > 0) setSource(`snap:${doneSnaps[0].id}`);
        const ml = mods || [];
        setModels(ml);
        if (ml.length > 0) setModelIds(ml.slice(0, 2).map((m: any) => m.id));
      })
      .catch(() => {});
  }, []);

  const handleRun = async (overrideSeed?: number) => {
    if (!source) {
      message.warning("请先选择真实分布底座快照");
      return;
    }
    setRunning(true);
    try {
      const data = await request.post<never, SimResult>(
        "/skin/suite/sim/run",
        {
          source,
          model_ids: modelIds,
          n_dogs: nDogs,
          n_days: nDays,
          mix_preset: mixPreset,
          noise_scale: noiseScale,
          dog_heterogeneity: dogHet,
          disconnect_rate: discRate,
          s1_blur: s1Blur,
          anti_jitter_days: antiJitter,
          seed: overrideSeed ?? seed,
        },
        { timeout: 120_000 }
      );
      setRes(data);
      message.success(`模拟完成：${data.n_dogs} 只狗 × ${data.n_days} 天（共 ${(data.total_dog_days / 10000).toFixed(1)} 万狗·天），耗时 ${(data.elapsed_ms / 1000).toFixed(1)}s`);
    } catch (e: any) {
      message.error(e?.response?.data?.detail || e?.message || "模拟失败");
    } finally {
      setRunning(false);
    }
  };

  const openDogAudit = async (dogIdx: number) => {
    if (!res) return;
    setDogLoading(true);
    setOnlyErrDays(false);
    try {
      const det = await request.get<never, SimDogDetail>(`/skin/suite/sim/${res.sim_id}/dog/${dogIdx}`);
      setDogModal(det);
    } catch (e: any) {
      message.error(e?.response?.data?.detail || "加载单狗审阅失败");
    } finally {
      setDogLoading(false);
    }
  };

  const curCalib = useMemo(
    () => res?.calibration_review.find((c) => c.grade === calibGrade) || res?.calibration_review[0],
    [res, calibGrade]
  );

  const filteredDogs = useMemo(() => {
    if (!res) return [];
    if (archFilter === "ALL") return res.sample_dogs;
    if (archFilter === "HARD") return res.sample_dogs.filter((d) => d.tag === "高误差重点审阅");
    return res.sample_dogs.filter((d) => d.archetype === archFilter);
  }, [res, archFilter]);

  const lbCols: ColumnsType<ModelRow> = [
    {
      title: "模型",
      dataIndex: "name",
      render: (v, r) => (
        <Space size={6}>
          <Tag color={r.model_id === "pm_rule" ? "default" : "purple"}>{r.model_id === "pm_rule" ? "规则基线" : "ML"}</Tag>
          <Text strong>{v}</Text>
        </Space>
      ),
    },
    {
      title: "防抖后准确率",
      dataIndex: "accuracy",
      sorter: (a, b) => a.accuracy - b.accuracy,
      render: (v, r) => (
        <Tooltip title={`去防抖前单日原始准确率：${r.raw_accuracy}%`}>
          <Text strong style={{ color: v >= 80 ? "#34d399" : v >= 70 ? "#fbbf24" : "#f87171" }}>
            {v}%
          </Text>
          <Text type="secondary" style={{ fontSize: 11, marginLeft: 4 }}>
            (原{r.raw_accuracy}%)
          </Text>
        </Tooltip>
      ),
    },
    { title: "Macro F1", dataIndex: "macro_f1", render: (v) => `${v}%` },
    {
      title: "S0 健康狗误报",
      dataIndex: "s0_fp_rate",
      render: (v) => <Text style={{ color: v <= 10 ? "#34d399" : v <= 20 ? "#fbbf24" : "#f87171" }}>{v}%</Text>,
    },
    { title: "S1 召回", dataIndex: "s1_recall", render: (v) => `${v}%` },
    {
      title: "S2 召回",
      dataIndex: "s2_recall",
      render: (v) => <Text style={{ color: v >= 85 ? "#34d399" : "#fbbf24" }}>{v}%</Text>,
    },
    { title: "单日抖动", dataIndex: "jitter_rate_pct", render: (v) => `${v}%` },
    { title: "健康犬年均误报天", dataIndex: "avg_healthy_fp_days", render: (v) => `${v} 天/年` },
    { title: "年均 Push", dataIndex: "avg_pushes_per_year", render: (v) => `${v} 次/年` },
  ];

  const calibCols: ColumnsType<CalibFeat> = [
    { title: "核心特征", dataIndex: "name", render: (v, r) => <Space><b>{v}</b><Text type="secondary" style={{ fontSize: 11 }}>{r.key}</Text></Space> },
    { title: "真实狗场均值", dataIndex: "real_mean", render: (v, r) => `${v}${r.unit}` },
    { title: "模拟集均值", dataIndex: "sim_mean", render: (v, r) => <b>{v}{r.unit}</b> },
    { title: "真实 P50 / P90", render: (_, r) => `${r.real_p50} / ${r.real_p90}` },
    { title: "模拟 P50 / P90", render: (_, r) => `${r.sim_p50} / ${r.sim_p90}` },
    {
      title: "均值偏差",
      dataIndex: "diff_pct",
      render: (v) => <Text style={{ color: Math.abs(v) <= 25 ? "#34d399" : "#fbbf24" }}>{v > 0 ? `+${v}%` : `${v}%`}</Text>,
    },
    {
      title: "合理性审核",
      dataIndex: "status",
      render: (v) =>
        v === "合理" ? (
          <Tag icon={<CheckCircleOutlined />} color="success">分布合理</Tag>
        ) : (
          <Tag icon={<WarningOutlined />} color="warning">{v}（可调参）</Tag>
        ),
    },
  ];

  const dogCols: ColumnsType<SampleDog> = [
    { title: "模拟狗编号", dataIndex: "dog_code", width: 105, render: (v) => <b>{v}</b> },
    {
      title: "画像类型",
      dataIndex: "archetype_name",
      width: 115,
      render: (v, r) => (
        <Space size={4}>
          <Tag color="blue">{v}</Tag>
          {r.tag === "高误差重点审阅" && <Tag color="red">高误差</Tag>}
        </Space>
      ),
    },
    { title: "个体基线倍率", dataIndex: "dog_mult", width: 110, render: (v) => `${v}x` },
    { title: "全年真值分布 (S0/S1/S2)", render: (_, r) => `S0 ${r.s0_days}天 · S1 ${r.s1_days}天 · S2 ${r.s2_days}天` },
    {
      title: "主模型准确率",
      dataIndex: "primary_acc",
      width: 120,
      sorter: (a, b) => a.primary_acc - b.primary_acc,
      render: (v, r) => (
        <Text strong style={{ color: v >= 85 ? "#34d399" : v >= 70 ? "#fbbf24" : "#f87171" }}>
          {v}% <Text type="secondary" style={{ fontSize: 11 }}>(错{r.err_days}天)</Text>
        </Text>
      ),
    },
    {
      title: "审阅操作",
      width: 120,
      render: (_, r) => (
        <Button size="small" icon={<EyeOutlined />} onClick={() => openDogAudit(r.dog_idx)}>
          审阅 365 天
        </Button>
      ),
    },
  ];

  const primaryMid = res?.model_leaderboard.find((m) => m.model_id !== "pm_rule")?.model_id || res?.model_leaderboard[0]?.model_id || "";

  const modalDays = useMemo(() => {
    if (!dogModal) return [];
    if (!onlyErrDays) return dogModal.days;
    return dogModal.days.filter((d) => !d.off && primaryMid && d.preds[primaryMid] && d.preds[primaryMid] !== d.gt);
  }, [dogModal, onlyErrDays, primaryMid]);

  return (
    <Space direction="vertical" size={14} style={{ width: "100%" }}>
      <Card
        size="small"
        title={
          <Space>
            <ExperimentOutlined style={{ color: "#5fd0c4" }} />
            <span>千犬 × 365 天真实模型压力模拟器（锚定狗场真实分布 · 支持审阅与调参）</span>
          </Space>
        }
        extra={
          <Space>
            {onJumpTab && (
              <>
                <Button size="small" icon={<SwapRightOutlined />} onClick={() => onJumpTab("suite-train")}>
                  去模型训练优化
                </Button>
                <Button size="small" icon={<SwapRightOutlined />} onClick={() => onJumpTab("suite-test")}>
                  去真实狗模型测试
                </Button>
              </>
            )}
          </Space>
        }
      >
        <Row gutter={[12, 10]} align="middle">
          <Col xs={24} md={7}>
            <div style={{ fontSize: 12, color: "#9aa5ba", marginBottom: 4 }}>真实分布底座快照（提取真实 S0/S1/S2 分布）</div>
            <Select
              style={{ width: "100%" }}
              value={source || undefined}
              onChange={setSource}
              options={snapshots.map((s) => ({ value: `snap:${s.id}`, label: s.name }))}
            />
          </Col>
          <Col xs={24} md={8}>
            <div style={{ fontSize: 12, color: "#9aa5ba", marginBottom: 4 }}>待压测的真实 ML 模型（自动附带 PM 规则版）</div>
            <Select
              mode="multiple"
              maxTagCount={2}
              style={{ width: "100%" }}
              value={modelIds}
              onChange={setModelIds}
              options={models.map((m) => ({ value: m.id, label: m.name }))}
            />
          </Col>
          <Col xs={12} md={4}>
            <div style={{ fontSize: 12, color: "#9aa5ba", marginBottom: 4 }}>模拟规模（狗数 × 天数）</div>
            <Select
              style={{ width: "100%" }}
              value={`${nDogs}x${nDays}`}
              onChange={(v) => {
                const [d1, d2] = v.split("x").map(Number);
                setNDogs(d1);
                setNDays(d2);
              }}
              options={[
                { value: "100x365", label: "100 只 × 365 天 (3.6万)" },
                { value: "300x365", label: "300 只 × 365 天 (11万)" },
                { value: "1000x365", label: "1000 只 × 365 天 (36.5万)" },
              ]}
            />
          </Col>
          <Col xs={12} md={5}>
            <div style={{ fontSize: 12, color: "#9aa5ba", marginBottom: 4 }}>犬群画像分布</div>
            <Select
              style={{ width: "100%" }}
              value={mixPreset}
              onChange={setMixPreset}
              options={[
                { value: "normal", label: "常态消费群体（健康为主）" },
                { value: "stress", label: "极端压力群体（高复发/拉锯）" },
                { value: "balanced", label: "8 大画像均衡（各 12.5%）" },
              ]}
            />
          </Col>
        </Row>

        <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid rgba(255,255,255,0.08)", display: "flex", flexWrap: "wrap", gap: 14, alignItems: "center", justifyContent: "space-between" }}>
          <Space wrap size={14}>
            <Space size={4}>
              <SlidersOutlined style={{ color: "#9aa5ba" }} />
              <Text type="secondary" style={{ fontSize: 12 }}>单日噪声</Text>
              <InputNumber size="small" min={0} max={0.6} step={0.05} value={noiseScale} onChange={(v) => setNoiseScale(Number(v ?? 0.15))} style={{ width: 64 }} />
            </Space>
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>个体差异</Text>
              <InputNumber size="small" min={0} max={0.6} step={0.05} value={dogHet} onChange={(v) => setDogHet(Number(v ?? 0.25))} style={{ width: 64 }} />
            </Space>
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>断联率</Text>
              <InputNumber size="small" min={0} max={0.4} step={0.02} value={discRate} onChange={(v) => setDiscRate(Number(v ?? 0.04))} style={{ width: 64 }} />
            </Space>
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>S1边界模糊</Text>
              <InputNumber size="small" min={0} max={0.5} step={0.05} value={s1Blur} onChange={(v) => setS1Blur(Number(v ?? 0.15))} style={{ width: 64 }} />
            </Space>
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>防抖确认</Text>
              <Select size="small" value={antiJitter} onChange={setAntiJitter} style={{ width: 78 }} options={[{ value: 1, label: "1天(无)" }, { value: 2, label: "2天" }, { value: 3, label: "3天" }]} />
            </Space>
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>种子</Text>
              <InputNumber size="small" min={1} max={99999} value={seed} onChange={(v) => setSeed(Number(v ?? 42))} style={{ width: 68 }} />
            </Space>
          </Space>
          <Space>
            <Button
              size="small"
              onClick={() => {
                const ns = Math.floor(Math.random() * 90000) + 1000;
                setSeed(ns);
                handleRun(ns);
              }}
              disabled={running}
            >
              换种子重跑
            </Button>
            <Button type="primary" icon={<PlayCircleOutlined />} loading={running} onClick={() => handleRun()}>
              运行千犬压力模拟
            </Button>
          </Space>
        </div>
      </Card>

      {running && (
        <Card size="small" style={{ textAlign: "center", padding: 28 }}>
          <Spin size="large" />
          <div style={{ marginTop: 12, color: "#9aa5ba" }}>正在基于真实狗场分布生成 {nDogs} 只狗 × {nDays} 天（{(nDogs * nDays / 10000).toFixed(1)} 万狗·天）并执行真实 ML 模型批量推理...</div>
        </Card>
      )}

      {res && !running && (
        <>
          <Row gutter={12}>
            <Col xs={12} md={6}><Card size="small"><Statistic title="总模拟狗·天" value={res.total_dog_days} suffix={`(${res.n_dogs}只×${res.n_days}天)`} /></Card></Col>
            <Col xs={12} md={6}><Card size="small"><Statistic title="有效佩戴狗·天" value={res.valid_dog_days} valueStyle={{ color: "#5fd0c4" }} /></Card></Col>
            <Col xs={12} md={6}><Card size="small"><Statistic title="最优模型准确率" value={Math.max(...res.model_leaderboard.map((m) => m.accuracy))} suffix="%" valueStyle={{ color: "#34d399" }} /></Card></Col>
            <Col xs={12} md={6}><Card size="small"><Statistic title="全量模拟推理耗时" value={(res.elapsed_ms / 1000).toFixed(2)} suffix="秒" /></Card></Col>
          </Row>

          {/* 1. Multi-model Stress Leaderboard */}
          <Card size="small" title="一、多模型千犬压力测试对比榜（真实 ML 模型批量推理结果）">
            <Table
              size="small"
              rowKey="model_id"
              pagination={false}
              dataSource={res.model_leaderboard}
              columns={lbCols}
              scroll={{ x: 960 }}
            />
          </Card>

          {/* 2. Per-Archetype Breakdown */}
          <Card size="small" title="二、按 8 种犬只画像拆解短板（快速定位哪类狗拖后腿）">
            <Row gutter={[10, 10]}>
              {res.archetypes.map((a) => {
                const rows = res.archetype_breakdown[a.id] || [];
                const cnt = res.archetype_counts[a.id] || 0;
                return (
                  <Col xs={24} md={12} lg={6} key={a.id}>
                    <Card
                      size="small"
                      style={{ background: "rgba(255,255,255,0.02)" }}
                      title={<Space size={6}><span>{a.short}</span><Tag>{cnt}只</Tag></Space>}
                    >
                      <div style={{ fontSize: 11.5, color: "#9aa5ba", marginBottom: 8, minHeight: 32 }}>{a.desc}</div>
                      {rows.map((r) => (
                        <div key={r.model_id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "3px 0", borderTop: "1px solid rgba(255,255,255,0.06)" }}>
                          <Tooltip title={r.name}>
                            <span style={{ maxWidth: 115, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {r.model_id === "pm_rule" ? "PM规则" : r.name.replace(/^12\d+无泄漏·/, "")}
                            </span>
                          </Tooltip>
                          <span>
                            <b style={{ color: r.accuracy >= 80 ? "#34d399" : r.accuracy >= 65 ? "#fbbf24" : "#f87171" }}>{r.accuracy}%</b>
                            <Text type="secondary" style={{ fontSize: 11, marginLeft: 4 }}>误{r.s0_fp_rate}%</Text>
                          </span>
                        </div>
                      ))}
                    </Card>
                  </Col>
                );
              })}
            </Row>
          </Card>

          {/* 3. Calibration & Sanity Review */}
          <Card
            size="small"
            title="三、模拟数据合理性审阅（真实狗场兽医真值 vs 本次模拟分布）"
            extra={
              <Segmented
                size="small"
                value={calibGrade}
                onChange={(v) => setCalibGrade(String(v))}
                options={res.calibration_review.map((c) => ({
                  value: c.grade,
                  label: `${c.grade}（真${c.real_n} / 模${c.sim_n}）`,
                }))}
              />
            }
          >
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 10 }}
              message="审阅指引：若某档位关键特征均值偏差超过 ±25%（标黄），说明当前噪声/个体差异/S1模糊度参数可能偏激进或偏保守，可直接调整上方模拟器参数后重跑。"
            />
            <Table
              size="small"
              rowKey="key"
              pagination={false}
              dataSource={curCalib?.features || []}
              columns={calibCols}
              scroll={{ x: 820 }}
            />
          </Card>

          {/* 4. Dog-level 365-day Audit */}
          <Card
            size="small"
            title="四、单狗 365 天数据抽样审阅（点开看模拟狗每天的特征与模型判别像不像真狗）"
            extra={
              <Select
                size="small"
                style={{ width: 180 }}
                value={archFilter}
                onChange={setArchFilter}
                options={[
                  { value: "ALL", label: "全部抽样狗" },
                  { value: "HARD", label: "仅高误差重点审阅" },
                  ...res.archetypes.map((a) => ({ value: a.id, label: a.short })),
                ]}
              />
            }
          >
            <Table
              size="small"
              rowKey="dog_idx"
              pagination={{ pageSize: 10 }}
              dataSource={filteredDogs}
              columns={dogCols}
            />
          </Card>
        </>
      )}

      {/* Single Simulated Dog 365-day Modal */}
      <Modal
        open={!!dogModal || dogLoading}
        onCancel={() => setDogModal(null)}
        footer={null}
        width={1060}
        title={
          dogModal
            ? `${dogModal.dog_code} · ${dogModal.archetype_name}（个体基线倍率 ${dogModal.dog_mult}x）— 365 天审阅`
            : "加载中..."
        }
      >
        {dogLoading && <Spin />}
        {dogModal && (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            {/* Visual 365-day comparison strips */}
            <div style={{ background: "rgba(255,255,255,0.03)", padding: 12, borderRadius: 8 }}>
              <div style={{ fontSize: 12, color: "#9aa5ba", marginBottom: 4 }}>真实皮肤状态（真值假设）</div>
              <div style={{ display: "grid", gridTemplateColumns: `repeat(${dogModal.days.length}, 1fr)`, height: 14, borderRadius: 3, overflow: "hidden", marginBottom: 8 }}>
                {dogModal.days.map((d) => (
                  <Tooltip key={d.day} title={`第${d.day}天 真值:${d.gt} 抓挠:${d.scratch_per_h}/h 深睡:${d.deep_night_rate}/h`}>
                    <div style={{ background: d.off ? TIER_COLOR["断联"] : TIER_COLOR[d.gt] }} />
                  </Tooltip>
                ))}
              </div>
              {Object.entries(dogModal.model_names).map(([mid, mname]) => (
                <div key={mid} style={{ marginBottom: 6 }}>
                  <div style={{ fontSize: 12, color: "#9aa5ba", marginBottom: 3 }}>模型输出：{mname}</div>
                  <div style={{ display: "grid", gridTemplateColumns: `repeat(${dogModal.days.length}, 1fr)`, height: 12, borderRadius: 3, overflow: "hidden" }}>
                    {dogModal.days.map((d) => {
                      const pv = d.preds[mid] || "断联";
                      return (
                        <Tooltip key={d.day} title={`第${d.day}天 预测:${pv}（真值:${d.gt}）`}>
                          <div style={{ background: TIER_COLOR[pv] || "#4b5563" }} />
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <Checkbox checked={onlyErrDays} onChange={(e) => setOnlyErrDays(e.target.checked)}>
                只看主模型判错的日期（便于核查是模拟器造得不合理，还是模型真短板）
              </Checkbox>
              <Text type="secondary" style={{ fontSize: 12 }}>共 {modalDays.length} 天</Text>
            </div>

            <Table
              size="small"
              rowKey="day"
              pagination={{ pageSize: 15 }}
              scroll={{ x: 880 }}
              dataSource={modalDays}
              columns={[
                { title: "天", dataIndex: "day", width: 58, render: (v) => `D${v}` },
                { title: "真值", dataIndex: "gt", width: 64, render: (v) => <Tag color={v === "S0" ? "green" : v === "S1" ? "orange" : "red"}>{v}</Tag> },
                ...Object.entries(dogModal.model_names).map(([mid, mname]) => ({
                  title: mid === "pm_rule" ? "PM规则" : mname.replace(/^12\d+无泄漏·/, "").slice(0, 12),
                  width: 90,
                  render: (_: any, r: SimDogDay) => {
                    const pv = r.preds[mid] || "断联";
                    const wrong = !r.off && pv !== r.gt;
                    return (
                      <Tag color={pv === "S0" ? "green" : pv === "S1" ? "orange" : pv === "S2" ? "red" : "default"} style={wrong ? { outline: "1px solid #f87171" } : undefined}>
                        {pv}
                      </Tag>
                    );
                  },
                })),
                { title: "佩戴h", dataIndex: "wear_h", width: 68 },
                { title: "抓挠/h", dataIndex: "scratch_per_h", width: 74 },
                { title: "凌晨深睡/h", dataIndex: "deep_night_rate", width: 88 },
                { title: "夜间/h", dataIndex: "zn_rate", width: 72 },
                { title: "单次秒", dataIndex: "avg_dur_sec", width: 72 },
                { title: "3天平滑", dataIndex: "ema3", width: 74 },
                { title: "个体倍率", dataIndex: "rel_count", width: 78, render: (v) => `${v}x` },
              ]}
            />
          </Space>
        )}
      </Modal>
    </Space>
  );
}

