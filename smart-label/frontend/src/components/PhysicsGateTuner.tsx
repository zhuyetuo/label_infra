import { useEffect, useMemo, useRef, useState } from "react";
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
  Slider,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  ControlOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  RollbackOutlined,
  SaveOutlined,
  SwapOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import request, { errMsg } from "@/utils/request";

const { Text } = Typography;

export interface SingleGateConfig {
  enabled: boolean;
  min_acc_rms: number;
  min_gyro_rms: number;
  walk_band_hi: number;
  max_walk_acc: number;
  min_sc_gyro: number;
  min_dom_gyro_hz: number;
  spec_logic: "or" | "and";
  trim_split: boolean;
  max_dur_s: number;
}

export interface LiveGateConfig {
  small: SingleGateConfig;
  medlarge: SingleGateConfig;
  updated_at?: string | null;
}

interface SegMetrics {
  dur_s: number;
  acc_rms: number;
  gyro_rms: number;
  dom_f_acc: number;
  dom_f_gyro: number;
  r_wk_26: number;
  r_wk_32: number;
  r_sc_a: number;
  r_sc_g_32: number;
  r_sc_g_35: number;
}

interface GateItem {
  key: string;
  source_id: string;
  source_label: string;
  size_group: "small" | "medlarge";
  task_id: number;
  seg_id?: number;
  label_id?: number;
  start_ms?: number;
  sample_code: string;
  start_ts: string;
  end_ts: string;
  conf: number;
  auto_truth: "tp" | "fp" | null;
  user_verdict: "tp" | "fp" | "boundary" | null;
  truth: "tp" | "fp" | "boundary" | null;
  metrics: SegMetrics;
}

interface RecentProject {
  id: number;
  name: string;
}

const DEFAULT_SINGLE: SingleGateConfig = {
  enabled: true,
  min_acc_rms: 0.08,
  min_gyro_rms: 18,
  walk_band_hi: 3.2,
  max_walk_acc: 0.12,
  min_sc_gyro: 0.25,
  min_dom_gyro_hz: 3.0,
  spec_logic: "or",
  trim_split: true,
  max_dur_s: 120,
};

const DEFAULT_CONFIG: LiveGateConfig = {
  small: { ...DEFAULT_SINGLE },
  medlarge: { ...DEFAULT_SINGLE },
};

const LOCKED_SETS = [
  { id: "set:23", label: "#23 影棚小型犬" },
  { id: "set:24", label: "#24 影棚中大型犬" },
  { id: "set:31", label: "#31 深圳小型犬" },
  { id: "set:32", label: "#32 深圳中大型犬" },
];

function evalSingle(m: SegMetrics, g: SingleGateConfig): { pass: boolean; reasons: string[] } {
  if (!g.enabled) return { pass: true, reasons: [] };
  const reasons: string[] = [];
  const lowAcc = m.acc_rms < g.min_acc_rms;
  const lowGyr = m.gyro_rms < g.min_gyro_rms;
  const tooLong = g.max_dur_s > 0 && g.max_dur_s < 300 && m.dur_s > g.max_dur_s;
  if (lowAcc) reasons.push(`Acc<${g.min_acc_rms.toFixed(2)}g`);
  if (lowGyr) reasons.push(`Gyro<${g.min_gyro_rms}°/s`);
  if (tooLong) reasons.push(`时长>${g.max_dur_s}s`);

  const rWk = g.walk_band_hi <= 2.7 ? m.r_wk_26 : m.r_wk_32;
  const walkHi = rWk >= g.max_walk_acc;
  const scLow = m.r_sc_g_35 < g.min_sc_gyro;
  const domLow = m.dom_f_gyro < g.min_dom_gyro_hz;
  const badSpec = g.spec_logic === "and" ? walkHi && (scLow || domLow) : walkHi || scLow || domLow;
  if (badSpec) {
    if (walkHi) reasons.push(`步频≥${Math.round(g.max_walk_acc * 100)}%`);
    if (scLow) reasons.push(`抓挠带<${Math.round(g.min_sc_gyro * 100)}%`);
    if (domLow) reasons.push(`主频<${g.min_dom_gyro_hz.toFixed(1)}Hz`);
  }
  return { pass: !(lowAcc || lowGyr || tooLong || badSpec), reasons };
}

function evalGate(item: GateItem, cfg: LiveGateConfig) {
  return evalSingle(item.metrics, cfg[item.size_group] || cfg.medlarge);
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

function computeStats(rows: GateItem[], cfg: LiveGateConfig) {
  let tpTotal = 0;
  let tpKept = 0;
  let fpTotal = 0;
  let fpCut = 0;
  let boundaryTotal = 0;
  let unlabeled = 0;
  for (const r of rows) {
    const ev = evalGate(r, cfg);
    if (r.truth === "tp" || r.truth === "boundary") {
      tpTotal++;
      if (ev.pass) tpKept++;
      if (r.truth === "boundary") boundaryTotal++;
    } else if (r.truth === "fp") {
      fpTotal++;
      if (!ev.pass) fpCut++;
    } else {
      unlabeled++;
    }
  }
  const fpLeaked = fpTotal - fpCut;
  const p = tpKept + fpLeaked > 0 ? tpKept / (tpKept + fpLeaked) : 0;
  const rec = tpTotal > 0 ? tpKept / tpTotal : 0;
  const f1 = p + rec > 0 ? (2 * p * rec) / (p + rec) : 0;
  return {
    total: rows.length,
    tpTotal,
    tpKept,
    tpKilled: tpTotal - tpKept,
    fpTotal,
    fpCut,
    fpLeaked,
    boundaryTotal,
    unlabeled,
    precision: p,
    recall: rec,
    f1,
  };
}

/**
 * Instant client-side grid search (<25ms) for optimal single-size gate parameters.
 * mode === "recall": maximize FP cut while keeping TP recall >= 92% (minimal false kills)
 * mode === "f1": maximize F1 score
 */
function autoOptimizeGroup(
  rows: GateItem[],
  base: SingleGateConfig,
  mode: "recall" | "f1"
): SingleGateConfig {
  const labeled = rows.filter((r) => r.truth === "tp" || r.truth === "boundary" || r.truth === "fp");
  if (labeled.length < 4) return base;
  let best = { ...base };
  let bestScore = -1e9;

  const bands: number[] = [2.6, 3.2];
  const logics: ("or" | "and")[] = ["and", "or"];
  const walkVals = [0.12, 0.16, 0.2, 0.25, 0.3, 0.36, 0.42];
  const scVals = [0.1, 0.15, 0.2, 0.25, 0.3];
  const domVals = [1.8, 2.2, 2.5, 2.8, 3.0, 3.3];

  for (const walk_band_hi of bands) {
    for (const spec_logic of logics) {
      for (const max_walk_acc of walkVals) {
        for (const min_sc_gyro of scVals) {
          for (const min_dom_gyro_hz of domVals) {
            const cand: SingleGateConfig = {
              ...base,
              enabled: true,
              walk_band_hi,
              spec_logic,
              max_walk_acc,
              min_sc_gyro,
              min_dom_gyro_hz,
            };
            let tpT = 0, tpK = 0, fpT = 0, fpC = 0;
            for (const r of labeled) {
              const pass = evalSingle(r.metrics, cand).pass;
              if (r.truth === "fp") {
                fpT++;
                if (!pass) fpC++;
              } else {
                tpT++;
                if (pass) tpK++;
              }
            }
            const rec = tpT > 0 ? tpK / tpT : 0;
            const fpL = fpT - fpC;
            const p = tpK + fpL > 0 ? tpK / (tpK + fpL) : 0;
            const f1 = p + rec > 0 ? (2 * p * rec) / (p + rec) : 0;
            let score = 0;
            if (mode === "recall") {
              // Strongly penalize killing >8% of TPs; among safe configs maximize FP cut + F1
              const killRate = 1 - rec;
              score = (killRate <= 0.08 ? 10 : -killRate * 50) + (fpT > 0 ? (fpC / fpT) * 3 : 0) + f1;
            } else {
              // Maximize F1, with slight preference for higher recall
              score = f1 * 10 + rec * 0.5;
            }
            if (score > bestScore) {
              bestScore = score;
              best = cand;
            }
          }
        }
      }
    }
  }
  return best;
}

export default function PhysicsGateTuner({
  onOpenTask,
}: {
  onOpenTask: (taskId: number, seekMs?: number | null, item?: { id: number; labelId?: number; labelName?: string }) => void;
}) {
  const [selectedSets, setSelectedSets] = useState<string[]>([
    "set:23",
    "set:24",
    "set:31",
    "set:32",
  ]);
  const [selectedProjects, setSelectedProjects] = useState<number[]>([]);
  const [studioOnly, setStudioOnly] = useState<boolean>(true);
  const [items, setItems] = useState<GateItem[]>([]);
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>([]);
  const [liveConfig, setLiveConfig] = useState<LiveGateConfig>(DEFAULT_CONFIG);
  const [draftConfig, setDraftConfig] = useState<LiveGateConfig>(DEFAULT_CONFIG);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // Default to actionable view ("leaked_fp") instead of dumping all 177 rows
  const [filterTab, setFilterTab] = useState<string>("leaked_fp");
  const [sizeFilter, setSizeFilter] = useState<string>("all");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const didInitRef = useRef(false);

  const sourcesList = useMemo(() => {
    return [...selectedSets, ...selectedProjects.map((id) => `proj:${id}`)];
  }, [selectedSets, selectedProjects]);

  const loadData = async (refresh = false, customSources?: string[], customStudioOnly?: boolean) => {
    const srcs = customSources ?? sourcesList;
    const sOnly = customStudioOnly ?? studioOnly;
    if (!srcs.length) {
      setItems([]);
      return;
    }
    setLoading(true);
    try {
      const data = await request.get<
        never,
        {
          items?: GateItem[];
          recent_projects?: RecentProject[];
          live_config?: Partial<LiveGateConfig>;
        }
      >("/model-versions/gate-tuner/items", {
        params: { sources: srcs.join(","), refresh, studio_only: sOnly },
      });
      setItems(data.items || []);
      setRecentProjects(data.recent_projects || []);
      if (data.live_config && !didInitRef.current) {
        const lc: LiveGateConfig = {
          small: { ...DEFAULT_SINGLE, ...(data.live_config.small || {}) },
          medlarge: { ...DEFAULT_SINGLE, ...(data.live_config.medlarge || {}) },
          updated_at: data.live_config.updated_at || null,
        };
        setLiveConfig(lc);
        setDraftConfig(JSON.parse(JSON.stringify(lc)));
        didInitRef.current = true;
      }
    } catch (e) {
      message.error(`加载门控调试数据失败：${errMsg(e)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-load immediately when user picks date projects or toggles studioOnly
  const handleProjectsChange = (pids: number[]) => {
    setSelectedProjects(pids);
    const nextSources = [...selectedSets, ...pids.map((id) => `proj:${id}`)];
    loadData(false, nextSources, studioOnly);
    if (pids.length > 0) {
      // Focus the bottom table directly on the newly picked date project's unlabeled items!
      setSourceFilter(`proj:${pids[pids.length - 1]}`);
      setFilterTab("all");
    } else {
      setSourceFilter("all");
      setFilterTab("leaked_fp");
    }
  };

  const handleStudioToggle = (val: boolean) => {
    setStudioOnly(val);
    if (selectedProjects.length > 0) {
      loadData(false, sourcesList, val);
    }
  };

  const handleSetsChange = (vals: string[]) => {
    setSelectedSets(vals);
    const nextSources = [...vals, ...selectedProjects.map((id) => `proj:${id}`)];
    loadData(false, nextSources, studioOnly);
  };

  const updateGroup = (grp: "small" | "medlarge", patch: Partial<SingleGateConfig>) => {
    setDraftConfig((prev) => ({
      ...prev,
      [grp]: { ...prev[grp], ...patch },
    }));
  };

  const handleAutoOptimize = (mode: "recall" | "f1") => {
    const smallRows = items.filter((x) => x.size_group === "small");
    const mlRows = items.filter((x) => x.size_group === "medlarge");
    const nextSmall = autoOptimizeGroup(smallRows, draftConfig.small, mode);
    const nextMl = autoOptimizeGroup(mlRows, draftConfig.medlarge, mode);
    setDraftConfig((prev) => ({
      ...prev,
      small: nextSmall,
      medlarge: nextMl,
    }));
    message.success(
      mode === "recall"
        ? "已自动寻优（保真抓挠模式）：小型犬与中大型犬分别匹配了最低错杀+最高拦截参数，请核对下方回归表后再点保存"
        : "已自动寻优（F1 最高模式）：请核对下方回归表，满意后点右上角「保存并热生效」"
    );
  };

  const handleSaveLive = async () => {
    setSaving(true);
    try {
      const saved = await request.put<never, LiveGateConfig>(
        "/model-versions/gate-tuner/config",
        draftConfig
      );
      setLiveConfig(saved);
      setDraftConfig(JSON.parse(JSON.stringify(saved)));
      message.success("已保存到线上物理门控（label_service 下次推理自动热生效，无需重启）");
    } catch (e) {
      message.error(`保存失败：${errMsg(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleFeedback = async (
    item: GateItem,
    verdict: "tp" | "fp" | "boundary" | "clear"
  ) => {
    const nextVerdict = item.user_verdict === verdict ? "clear" : verdict;
    try {
      await request.post("/model-versions/gate-tuner/feedback", {
        item_key: item.key,
        verdict: nextVerdict,
      });
      setItems((prev) =>
        prev.map((x) => {
          if (x.key !== item.key) return x;
          const uv = nextVerdict === "clear" ? null : nextVerdict;
          return {
            ...x,
            user_verdict: uv,
            truth: uv || x.auto_truth,
          };
        })
      );
    } catch (e) {
      message.error(`保存标记失败：${errMsg(e)}`);
    }
  };

  const regressionRows = useMemo(() => {
    const bySource = new Map<string, { label: string; size: string; rows: GateItem[] }>();
    for (const it of items) {
      const cur = bySource.get(it.source_id);
      if (cur) {
        cur.rows.push(it);
      } else {
        bySource.set(it.source_id, {
          label: it.source_label,
          size: it.size_group,
          rows: [it],
        });
      }
    }
    return Array.from(bySource.entries()).map(([sid, info]) => {
      const draft = computeStats(info.rows, draftConfig);
      const live = computeStats(info.rows, liveConfig);
      const sizes = new Set(info.rows.map((r) => r.size_group));
      return {
        key: sid,
        source_id: sid,
        source_label: info.label,
        size_label:
          sizes.size > 1 ? "混合" : info.size === "small" ? "小型犬" : "中大型犬",
        draft,
        live,
        deltaTp: draft.tpKept - live.tpKept,
        deltaFpLeaked: draft.fpLeaked - live.fpLeaked,
        deltaP: draft.precision - live.precision,
        regressed: draft.tpKept < live.tpKept || draft.fpLeaked > live.fpLeaked,
      };
    });
  }, [items, draftConfig, liveConfig]);

  const totalDraft = useMemo(() => computeStats(items, draftConfig), [items, draftConfig]);
  const totalLive = useMemo(() => computeStats(items, liveConfig), [items, liveConfig]);
  const regressedSources = useMemo(
    () => regressionRows.filter((r) => r.regressed),
    [regressionRows]
  );

  const ceilingDiag = useMemo(() => {
    const out: Record<"small" | "medlarge", { leaked: number; overlap: number }> = {
      small: { leaked: 0, overlap: 0 },
      medlarge: { leaked: 0, overlap: 0 },
    };
    for (const grp of ["small", "medlarge"] as const) {
      const sub = items.filter((x) => x.size_group === grp);
      const tps = sub.filter((x) => x.truth === "tp" || x.truth === "boundary");
      const leakedFps = sub.filter((x) => x.truth === "fp" && evalGate(x, draftConfig).pass);
      out[grp].leaked = leakedFps.length;
      if (tps.length < 4 || !leakedFps.length) continue;
      const g = draftConfig[grp];
      const getWk = (m: SegMetrics) => (g.walk_band_hi <= 2.7 ? m.r_wk_26 : m.r_wk_32);
      const dims = [
        tps.map((x) => x.metrics.acc_rms).sort((a, b) => a - b),
        tps.map((x) => x.metrics.gyro_rms).sort((a, b) => a - b),
        tps.map((x) => getWk(x.metrics)).sort((a, b) => a - b),
        tps.map((x) => x.metrics.r_sc_g_35).sort((a, b) => a - b),
        tps.map((x) => x.metrics.dom_f_gyro).sort((a, b) => a - b),
      ];
      const bands = dims.map((arr) => [quantile(arr, 0.25), quantile(arr, 0.75)] as const);
      let overlap = 0;
      for (const fp of leakedFps) {
        const vals = [
          fp.metrics.acc_rms,
          fp.metrics.gyro_rms,
          getWk(fp.metrics),
          fp.metrics.r_sc_g_35,
          fp.metrics.dom_f_gyro,
        ];
        let hits = 0;
        for (let i = 0; i < 5; i++) {
          if (vals[i] >= bands[i][0] && vals[i] <= bands[i][1]) hits++;
        }
        if (hits >= 4) overlap++;
      }
      out[grp].overlap = overlap;
    }
    return out;
  }, [items, draftConfig]);

  const evaluatedItems = useMemo(() => {
    return items.map((it) => ({
      ...it,
      evalRes: evalGate(it, draftConfig),
    }));
  }, [items, draftConfig]);

  // Scope counts by selected sourceFilter & sizeFilter so the numbers match the visible subset!
  const scopedItems = useMemo(() => {
    return evaluatedItems.filter((it) => {
      if (sizeFilter !== "all" && it.size_group !== sizeFilter) return false;
      if (sourceFilter !== "all" && it.source_id !== sourceFilter) return false;
      return true;
    });
  }, [evaluatedItems, sizeFilter, sourceFilter]);

  const tabCounts = useMemo(() => {
    let killedTp = 0;
    let leakedFp = 0;
    let boundary = 0;
    let unlabeled = 0;
    for (const it of scopedItems) {
      if ((it.truth === "tp" || it.truth === "boundary") && !it.evalRes.pass) killedTp++;
      if (it.truth === "fp" && it.evalRes.pass) leakedFp++;
      if (it.truth === "boundary") boundary++;
      if (!it.truth) unlabeled++;
    }
    return { all: scopedItems.length, killedTp, leakedFp, boundary, unlabeled };
  }, [scopedItems]);

  const filteredItems = useMemo(() => {
    return scopedItems.filter((it) => {
      if (filterTab === "killed_tp")
        return (it.truth === "tp" || it.truth === "boundary") && !it.evalRes.pass;
      if (filterTab === "leaked_fp") return it.truth === "fp" && it.evalRes.pass;
      if (filterTab === "boundary") return it.truth === "boundary";
      if (filterTab === "unlabeled") return !it.truth;
      return true;
    });
  }, [scopedItems, filterTab]);

  const isDirty = useMemo(
    () =>
      JSON.stringify({ small: draftConfig.small, medlarge: draftConfig.medlarge }) !==
      JSON.stringify({ small: liveConfig.small, medlarge: liveConfig.medlarge }),
    [draftConfig, liveConfig]
  );

  const renderGateCard = (grp: "small" | "medlarge", title: string, accent: string) => {
    const g = draftConfig[grp];
    const other: "small" | "medlarge" = grp === "small" ? "medlarge" : "small";
    return (
      <Card
        size="small"
        title={
          <Space>
            <Tag color={accent} style={{ margin: 0 }}>
              {grp === "small" ? "小型犬" : "中大型犬"}
            </Tag>
            <span>{title}</span>
          </Space>
        }
        extra={
          <Space size={8}>
            <Tooltip title="复制到另一体型">
              <Button
                size="small"
                type="text"
                icon={<SwapOutlined />}
                onClick={() => updateGroup(other, { ...g })}
              >
                同步到{other === "small" ? "小犬" : "中大犬"}
              </Button>
            </Tooltip>
            <Switch
              size="small"
              checked={g.enabled}
              checkedChildren="启用"
              unCheckedChildren="关闭"
              onChange={(v) => updateGroup(grp, { enabled: v })}
            />
          </Space>
        }
        style={{ opacity: g.enabled ? 1 : 0.6 }}
      >
        <Row gutter={[12, 6]}>
          <Col span={12}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span>加速度强度底线 (防静止)</span>
              <Text strong>{g.min_acc_rms.toFixed(2)} g</Text>
            </div>
            <Slider
              min={0}
              max={0.3}
              step={0.01}
              value={g.min_acc_rms}
              onChange={(v) => updateGroup(grp, { min_acc_rms: v })}
              style={{ margin: "4px 0 8px" }}
            />
          </Col>
          <Col span={12}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span>陀螺仪强度底线 (防静止)</span>
              <Text strong>{g.min_gyro_rms.toFixed(0)} °/s</Text>
            </div>
            <Slider
              min={0}
              max={60}
              step={2}
              value={g.min_gyro_rms}
              onChange={(v) => updateGroup(grp, { min_gyro_rms: v })}
              style={{ margin: "4px 0 8px" }}
            />
          </Col>
          <Col span={12}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span>步频带占比上限 (防走/跑/跳)</span>
              <Text strong>{Math.round(g.max_walk_acc * 100)}%</Text>
            </div>
            <Slider
              min={0.05}
              max={0.5}
              step={0.01}
              value={g.max_walk_acc}
              onChange={(v) => updateGroup(grp, { max_walk_acc: v })}
              style={{ margin: "4px 0 8px" }}
            />
          </Col>
          <Col span={12}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span>陀螺抓挠带(3.5-7.5Hz)下限</span>
              <Text strong>{Math.round(g.min_sc_gyro * 100)}%</Text>
            </div>
            <Slider
              min={0}
              max={0.5}
              step={0.01}
              value={g.min_sc_gyro}
              onChange={(v) => updateGroup(grp, { min_sc_gyro: v })}
              style={{ margin: "4px 0 8px" }}
            />
          </Col>
          <Col span={12}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span>陀螺仪主频下限</span>
              <Text strong>{g.min_dom_gyro_hz.toFixed(1)} Hz</Text>
            </div>
            <Slider
              min={1.5}
              max={4.0}
              step={0.1}
              value={g.min_dom_gyro_hz}
              onChange={(v) => updateGroup(grp, { min_dom_gyro_hz: v })}
              style={{ margin: "4px 0 8px" }}
            />
          </Col>
          <Col span={12}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span>单段最大时长上限 (防长时活动锁死)</span>
              <Text strong>{g.max_dur_s >= 300 ? "不限" : `${g.max_dur_s}s`}</Text>
            </div>
            <Slider
              min={30}
              max={300}
              step={10}
              value={g.max_dur_s ?? 120}
              onChange={(v) => updateGroup(grp, { max_dur_s: v })}
              style={{ margin: "4px 0 8px" }}
            />
          </Col>
          <Col span={24}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                fontSize: 12,
                marginBottom: 4,
              }}
            >
              <span>步频带上限 / 频谱拦截逻辑 / 裁边拆段</span>
              <Switch
                size="small"
                checked={g.trim_split}
                checkedChildren="裁边拆段开"
                unCheckedChildren="关"
                onChange={(v) => updateGroup(grp, { trim_split: v })}
              />
            </div>
            <Space size={6} wrap>
              <Segmented
                size="small"
                value={g.walk_band_hi <= 2.7 ? 2.6 : 3.2}
                options={[
                  { label: "1-2.6Hz (中大犬)", value: 2.6 },
                  { label: "1-3.2Hz (小犬)", value: 3.2 },
                ]}
                onChange={(v) => updateGroup(grp, { walk_band_hi: Number(v) })}
              />
              <Segmented
                size="small"
                value={g.spec_logic}
                options={[
                  { label: "严格 OR", value: "or" },
                  { label: "宽松 AND", value: "and" },
                ]}
                onChange={(v) => updateGroup(grp, { spec_logic: v as "or" | "and" })}
              />
            </Space>
          </Col>
        </Row>
      </Card>
    );
  };

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      {/* Top Toolbar: Date-first + Auto-Optimize + Save */}
      <Card size="small">
        <Space direction="vertical" size={10} style={{ width: "100%" }}>
          {/* Row 1: Pick Date Project (auto-loads!) + Auto-Optimize + Save */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 10,
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Space wrap size={10}>
              <ControlOutlined style={{ color: "#a78bfa", fontSize: 16 }} />
              <Text strong>按日期项目抽检：</Text>
              <Select
                mode="multiple"
                allowClear
                showSearch
                optionFilterProp="label"
                size="small"
                style={{ minWidth: 280, maxWidth: 480 }}
                placeholder="选任意日期项目（如 2026-12-13 / 12-14，选中即自动加载）"
                value={selectedProjects}
                onChange={handleProjectsChange}
                options={recentProjects.map((p) => ({
                  label: `#${p.id} ${p.name}`,
                  value: p.id,
                }))}
              />
              <Segmented
                size="small"
                value={studioOnly ? "studio" : "all"}
                options={[
                  { label: "仅影棚", value: "studio" },
                  { label: "全部场地(含狗场)", value: "all" },
                ]}
                onChange={(v) => handleStudioToggle(v === "studio")}
              />
              <Tooltip title="忽略缓存重新计算 6 轴物理特征">
                <Button
                  size="small"
                  icon={<ReloadOutlined />}
                  loading={loading}
                  onClick={() => loadData(true)}
                >
                  重算
                </Button>
              </Tooltip>
            </Space>
            <Space wrap size={8}>
              <Tooltip title="分别对小型犬和中大型犬自动寻优：保住 ≥92% 真抓挠不错杀，同时最大化误报拦截">
                <Button
                  size="small"
                  icon={<ThunderboltOutlined />}
                  style={{ borderColor: "#22c55e", color: "#4ade80" }}
                  onClick={() => handleAutoOptimize("recall")}
                >
                  🎯 自动寻优·保真抓挠
                </Button>
              </Tooltip>
              <Tooltip title="分别对小型犬和中大型犬自动寻优：最大化综合 F1">
                <Button
                  size="small"
                  icon={<ThunderboltOutlined />}
                  style={{ borderColor: "#a78bfa", color: "#c4b5fd" }}
                  onClick={() => handleAutoOptimize("f1")}
                >
                  ⚡ 自动寻优·F1 最高
                </Button>
              </Tooltip>
              <Button
                size="small"
                icon={<RollbackOutlined />}
                disabled={!isDirty}
                onClick={() => setDraftConfig(JSON.parse(JSON.stringify(liveConfig)))}
              >
                恢复线上值
              </Button>
              <Button
                size="small"
                type="primary"
                icon={<SaveOutlined />}
                loading={saving}
                disabled={!isDirty}
                onClick={handleSaveLive}
              >
                保存并热生效
              </Button>
            </Space>
          </div>

          {/* Row 2: Background locked regression sets */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              后台防退化基准集（已有真值，无需人工逐条看，只用于防止调偏）：
            </Text>
            <Checkbox.Group
              options={LOCKED_SETS.map((s) => ({ label: s.label, value: s.id }))}
              value={selectedSets}
              onChange={(vals) => handleSetsChange(vals as string[])}
            />
            {liveConfig.updated_at && (
              <Text type="secondary" style={{ fontSize: 12, marginLeft: "auto" }}>
                线上版本：{liveConfig.updated_at}
              </Text>
            )}
          </div>
        </Space>
      </Card>

      {/* Dual-size Sliders */}
      <Row gutter={12}>
        <Col xs={24} lg={12}>
          {renderGateCard("small", "影棚 bibi / 小满、深圳小型犬", "purple")}
        </Col>
        <Col xs={24} lg={12}>
          {renderGateCard("medlarge", "影棚巴利 / lulu、博朗旺全员、深圳中大犬", "blue")}
        </Col>
      </Row>

      <Spin spinning={loading}>
        {/* Regression Alerts & Physics Ceiling Diagnosis */}
        <Space direction="vertical" size={8} style={{ width: "100%", marginBottom: 12 }}>
          {isDirty && regressedSources.length > 0 && (
            <Alert
              type="error"
              showIcon
              icon={<WarningOutlined />}
              message={`检测到跨数据源退化风险：${regressedSources
                .map((r) => r.source_label)
                .join("、")} 出现真抓挠错杀增加或误报回弹，请确认后再保存！`}
            />
          )}
          {isDirty && regressedSources.length === 0 && items.length > 0 && (
            <Alert
              type="success"
              showIcon
              message={`全池 ${regressionRows.length} 个数据源均无退化！总真抓挠保留 ${totalDraft.tpKept}/${totalDraft.tpTotal}（${
                totalDraft.tpKept - totalLive.tpKept >= 0 ? "+" : ""
              }${totalDraft.tpKept - totalLive.tpKept}），误报拦截 ${totalDraft.fpCut}/${
                totalDraft.fpTotal
              }，综合精确率 ${(totalDraft.precision * 100).toFixed(1)}%，综合 F1 ${(
                totalDraft.f1 * 100
              ).toFixed(1)}%`}
            />
          )}
          {(ceilingDiag.small.leaked > 0 || ceilingDiag.medlarge.leaked > 0) && (
            <Alert
              type="info"
              showIcon
              message={
                <span>
                  <strong>物理门控上限诊断：</strong>
                  小型犬仍漏网误报 <strong>{ceilingDiag.small.leaked}</strong> 条（其中{" "}
                  <Text type="warning" strong>
                    {ceilingDiag.small.overlap} 条
                  </Text>{" "}
                  落入真抓挠核心区间）；中大型犬仍漏网误报{" "}
                  <strong>{ceilingDiag.medlarge.leaked}</strong> 条（其中{" "}
                  <Text type="warning" strong>
                    {ceilingDiag.medlarge.overlap} 条
                  </Text>{" "}
                  落入真抓挠核心区间）。这部分已触及物理门控上限，应交给模型加负例重训。
                </span>
              }
            />
          )}
        </Space>

        {/* Cross-Source Regression Table */}
        <Card
          size="small"
          title="1. 多源跨日回归看板（点击任意一行可只看该数据源的异常片段）"
          extra={
            <Space size={16} style={{ fontSize: 12 }}>
              <span>
                汇总真抓挠保留：
                <Text strong style={{ color: "#4ade80" }}>
                  {totalDraft.tpKept}/{totalDraft.tpTotal}
                </Text>
              </span>
              <span>
                汇总误报拦截：
                <Text strong style={{ color: "#60a5fa" }}>
                  {totalDraft.fpCut}/{totalDraft.fpTotal}
                </Text>
              </span>
              <span>
                综合精确率：<Text strong>{(totalDraft.precision * 100).toFixed(1)}%</Text>
              </span>
              <span>
                综合 F1：<Text strong>{(totalDraft.f1 * 100).toFixed(1)}%</Text>
              </span>
            </Space>
          }
          style={{ marginBottom: 12 }}
        >
          {regressionRows.length ? (
            <Table
              size="small"
              pagination={false}
              dataSource={regressionRows}
              onRow={(rec) => ({
                style: {
                  cursor: "pointer",
                  background: sourceFilter === rec.source_id ? "rgba(139,92,246,0.12)" : undefined,
                },
                onClick: () =>
                  setSourceFilter((prev) => (prev === rec.source_id ? "all" : rec.source_id)),
              })}
              columns={[
                {
                  title: "数据源",
                  dataIndex: "source_label",
                  render: (v: string, r) => (
                    <Space size={6}>
                      <Text strong>{v}</Text>
                      <Tag color={r.size_label === "小型犬" ? "purple" : "blue"}>
                        {r.size_label}
                      </Tag>
                      {r.regressed && isDirty && <Tag color="error">退化</Tag>}
                    </Space>
                  ),
                },
                {
                  title: "真抓挠保留 (TP)",
                  render: (_, r) => (
                    <Space size={6}>
                      <Text strong style={{ color: r.draft.tpKilled > 0 ? "#fbbf24" : "#4ade80" }}>
                        {r.draft.tpKept} / {r.draft.tpTotal}
                      </Text>
                      {r.draft.tpKilled > 0 && (
                        <Text type="danger" style={{ fontSize: 11 }}>
                          (错杀 {r.draft.tpKilled})
                        </Text>
                      )}
                      {r.deltaTp !== 0 && (
                        <Tag color={r.deltaTp > 0 ? "success" : "error"}>
                          {r.deltaTp > 0 ? `+${r.deltaTp}` : r.deltaTp}
                        </Tag>
                      )}
                    </Space>
                  ),
                },
                {
                  title: "误报拦截 (FP Cut)",
                  render: (_, r) => (
                    <Space size={6}>
                      <Text strong style={{ color: "#60a5fa" }}>
                        {r.draft.fpCut} / {r.draft.fpTotal}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        (漏网 {r.draft.fpLeaked})
                      </Text>
                      {r.deltaFpLeaked !== 0 && (
                        <Tag color={r.deltaFpLeaked < 0 ? "success" : "error"}>
                          {r.deltaFpLeaked < 0
                            ? `多拦 ${-r.deltaFpLeaked}`
                            : `多漏 +${r.deltaFpLeaked}`}
                        </Tag>
                      )}
                    </Space>
                  ),
                },
                {
                  title: "精确率 P",
                  render: (_, r) => (
                    <Space size={4}>
                      <Text strong>{(r.draft.precision * 100).toFixed(1)}%</Text>
                      {Math.abs(r.deltaP) >= 0.001 && (
                        <Text
                          style={{
                            fontSize: 11,
                            color: r.deltaP > 0 ? "#4ade80" : "#f87171",
                          }}
                        >
                          ({r.deltaP > 0 ? "+" : ""}
                          {(r.deltaP * 100).toFixed(1)}%)
                        </Text>
                      )}
                    </Space>
                  ),
                },
                {
                  title: "F1",
                  render: (_, r) => <Text strong>{(r.draft.f1 * 100).toFixed(1)}%</Text>,
                },
                {
                  title: "已标起止偏大 / 待标",
                  render: (_, r) => (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      偏大 {r.draft.boundaryTotal} · 待标 {r.draft.unlabeled}
                    </Text>
                  ),
                },
              ]}
            />
          ) : (
            <Empty description="暂无数据，请从上方选择日期项目或勾选基准集" />
          )}
        </Card>

        {/* Focused Actionable Segment Table */}
        <Card
          size="small"
          title="2. 重点异常片段核对（默认只看漏网误报/所选日期项目，不用翻几百条）"
          extra={
            <Space wrap size={8}>
              <Segmented
                size="small"
                value={filterTab}
                onChange={(v) => setFilterTab(String(v))}
                options={[
                  { label: `⚠ 漏网误报 (${tabCounts.leakedFp})`, value: "leaked_fp" },
                  { label: `❌ 错杀真抓挠 (${tabCounts.killedTp})`, value: "killed_tp" },
                  { label: `待打标 (${tabCounts.unlabeled})`, value: "unlabeled" },
                  { label: `↔ 起止偏大 (${tabCounts.boundary})`, value: "boundary" },
                  { label: `全部 (${tabCounts.all})`, value: "all" },
                ]}
              />
              <Select
                size="small"
                style={{ width: 110 }}
                value={sizeFilter}
                onChange={setSizeFilter}
                options={[
                  { label: "全部体型", value: "all" },
                  { label: "仅小型犬", value: "small" },
                  { label: "仅中大型犬", value: "medlarge" },
                ]}
              />
              <Select
                size="small"
                style={{ width: 190 }}
                value={sourceFilter}
                onChange={setSourceFilter}
                options={[
                  { label: "全部数据源", value: "all" },
                  ...regressionRows.map((r) => ({
                    label: r.source_label,
                    value: r.source_id,
                  })),
                ]}
              />
            </Space>
          }
        >
          <Table
            size="small"
            rowKey="key"
            dataSource={filteredItems}
            pagination={{ pageSize: 15, showSizeChanger: true, pageSizeOptions: [15, 30, 50] }}
            columns={[
              {
                title: "来源 / 样本",
                width: 240,
                render: (_, r) => (
                  <div>
                    <Space size={4}>
                      <Tag
                        color={r.size_group === "small" ? "purple" : "blue"}
                        style={{ margin: 0, fontSize: 11 }}
                      >
                        {r.size_group === "small" ? "小犬" : "中大犬"}
                      </Tag>
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        {r.source_label}
                      </Text>
                    </Space>
                    <div style={{ fontSize: 12, marginTop: 2 }}>
                      <Text strong>{r.sample_code}</Text>
                    </div>
                    <div style={{ fontSize: 11, color: "#94a3b8" }}>
                      {r.start_ts.slice(11, 19)} ~ {r.end_ts.slice(11, 19)} ({r.metrics.dur_s}s ·
                      置信 {(r.conf * 100).toFixed(0)}%)
                    </div>
                  </div>
                ),
              },
              {
                title: "6 轴物理指标",
                width: 270,
                render: (_, r) => {
                  const g = draftConfig[r.size_group] || draftConfig.medlarge;
                  const rWk = g.walk_band_hi <= 2.7 ? r.metrics.r_wk_26 : r.metrics.r_wk_32;
                  return (
                    <Space size={[6, 4]} wrap style={{ fontSize: 11 }}>
                      <Tag style={{ margin: 0 }}>Acc {r.metrics.acc_rms.toFixed(2)}g</Tag>
                      <Tag style={{ margin: 0 }}>Gyro {r.metrics.gyro_rms.toFixed(0)}°/s</Tag>
                      <Tag
                        color={rWk >= g.max_walk_acc ? "orange" : undefined}
                        style={{ margin: 0 }}
                      >
                        步频 {(rWk * 100).toFixed(1)}%
                      </Tag>
                      <Tag
                        color={r.metrics.r_sc_g_35 < g.min_sc_gyro ? "orange" : "green"}
                        style={{ margin: 0 }}
                      >
                        抓挠带 {(r.metrics.r_sc_g_35 * 100).toFixed(1)}%
                      </Tag>
                      <Tag
                        color={r.metrics.dom_f_gyro < g.min_dom_gyro_hz ? "orange" : "cyan"}
                        style={{ margin: 0 }}
                      >
                        主频 {r.metrics.dom_f_gyro.toFixed(2)}Hz
                      </Tag>
                    </Space>
                  );
                },
              },
              {
                title: "当前门控结果",
                width: 170,
                render: (_, r) =>
                  r.evalRes.pass ? (
                    <Tag icon={<CheckCircleOutlined />} color="success">
                      放行 (保留抓挠)
                    </Tag>
                  ) : (
                    <div>
                      <Tag icon={<CloseCircleOutlined />} color="error">
                        拦截
                      </Tag>
                      <div style={{ fontSize: 11, color: "#fca5a5", marginTop: 2 }}>
                        {r.evalRes.reasons.join(" · ")}
                      </div>
                    </div>
                  ),
              },
              {
                title: "人工确认（点选纠偏）",
                width: 260,
                render: (_, r) => (
                  <Space size={4}>
                    <Button
                      size="small"
                      type={r.truth === "tp" ? "primary" : "default"}
                      style={
                        r.truth === "tp"
                          ? { background: "#16a34a", borderColor: "#16a34a" }
                          : undefined
                      }
                      onClick={() => handleFeedback(r, "tp")}
                    >
                      ✅ 真抓挠
                    </Button>
                    <Button
                      size="small"
                      danger={r.truth === "fp"}
                      type={r.truth === "fp" ? "primary" : "default"}
                      onClick={() => handleFeedback(r, "fp")}
                    >
                      ❌ 误报
                    </Button>
                    <Button
                      size="small"
                      type={r.truth === "boundary" ? "primary" : "default"}
                      style={
                        r.truth === "boundary"
                          ? { background: "#d97706", borderColor: "#d97706" }
                          : undefined
                      }
                      onClick={() => handleFeedback(r, "boundary")}
                    >
                      ↔ 起止偏大
                    </Button>
                  </Space>
                ),
              },
              {
                title: "视频复核",
                width: 96,
                render: (_, r) => (
                  <Button
                    size="small"
                    type="link"
                    icon={<PlayCircleOutlined />}
                    onClick={() => onOpenTask(r.task_id, r.start_ms ?? null, r.seg_id ? { id: r.seg_id, labelId: r.label_id, labelName: "抓挠" } : undefined)}
                  >
                    看视频
                  </Button>
                ),
              },
            ]}
          />
        </Card>
      </Spin>
    </Space>
  );
}
