import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Alert, Card, Button, Checkbox, DatePicker, Descriptions, Input, InputNumber, Modal, Popconfirm, Progress, Radio, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography, message,
  Segmented, Switch,
} from "antd";
import { QuestionCircleOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/authStore";
import { setDogCareFocus } from "@/api/dogs";
import PhotoGallery from "@/components/PhotoGallery";
import SkinAccuracy from "@/components/SkinAccuracy";
import { MlResults, MlSimulate, MlTraining } from "@/components/SkinMl";
import { SkinModelTrainTab, SkinModelTestTab } from "@/components/SkinSuite";
import SkinSimTab from "@/components/SkinSimTab";
import { MlFeatureTable } from "@/components/SkinMlExplain";
import { SkinStandardHelp, useStandardInset } from "@/components/SkinStandard";
import DeviceTimeline from "@/components/DeviceTimeline";
import DogMetaFilter, { dogMetaText, dogOptions, matchDogMeta } from "@/components/DogMetaFilter";
import { CExplain, DeltaExplain, EXPLAIN_TOOLTIP, SExplain, ScratchExplain } from "@/components/ScoreExplain";
import { METRICS, TierDistribution, TrendChart } from "@/components/TrackingCharts";
import DogInfoPopover from "@/components/DogInfoPopover";
import { parseSampleTime, sampleDisplayName } from "@/utils/sampleName";
import { imuOf } from "@/utils/imuOf";
import { usePersistedSort } from "@/utils/persistedSort";
import { useResizableColumns } from "@/utils/resizableColumns";
import { TaskStatusTag } from "@/utils/taskStatus";
import AnnotationWorkspace from "@/components/AnnotationWorkspace";
import { claimTask, getTask, reopenTask } from "@/api/tasks";
import { approveWholeTask, confirmScratchOnly } from "@/utils/confirmTask";
import { listLabels } from "@/api/labels";
import type { LabelDefinition, Task } from "@/types";
import {
  getSkinDataRange,
  purgeSkinDailyStats,
  deleteSkinRecord, deleteWeekly, markScratchChecked, getSkinOptions, listSkinRecords, listWeekly, saveSkinRecord, skinCScore, skinMlPredictC, skinMlPredictS,
  skinDailyTracking, skinLinkRefreshStart, skinLinkRefreshStatus, skinLinkStaleness, skinLinkStats, skinMlPreview, skinMlScan, skinQScore, skinSTotal, skinStatsScan, skinStatsToC, upsertWeekly, weeklyAutofill, weeklyDefaults, weeklyRecomputeAll,
  type Answers, type CInputs, type CResult, type CSource, type LinkRow, type MlPredict, type MlRow, type QScore, type SResult, type SkinOptions, type SkinRecord, type StatsRow, type TrackingRow, type WeeklyRow,
} from "@/api/skin";
import { listProjects } from "@/api/projects";

// 皮肤评估：pm_skin_scoring 那个 Gradio（填写问答 / 导入IMU统计 / C值 / S总分 / ML对比 /
// 周报表 / 历史记录）的 React 版。所有分值由 imu_train/label_service 按 PM 规则算
// （规则只有一份在那边），这边只做界面和记录/周报表的存储。几个标签页共享同一份
// 状态（问答答案、C 值结果、选中的日期/机位/狗），跟 Gradio 版"跨标签联动"一致。

const EMPTY_C: CInputs = {
  baseline_count: 0, baseline_duration_min: 0, today_count: 0, today_duration_min: 0,
  cluster_count: 0, persistence_days: 0, zn: 0, zd: 0, long_scratch: false, has_baseline: true,
};
const tierColor = (t?: string | null) => (t?.endsWith("2") ? "red" : t?.endsWith("1") ? "orange" : t ? "green" : undefined);
const fmt = (v: unknown, nd = 2) => (v == null || v === "" ? "—" : typeof v === "number" ? v.toFixed(nd) : String(v));
const SOURCE_LABEL: Record<CSource, string> = { ai: "来源：标注平台 AI 版", human: "来源：标注平台人工版", stats: "来源：stats.csv", manual: "来源：手填" };

// 兽医 / 实习生（非管理员）只看「皮肤照片」评 S0 / S1 / S2：同一个页面，只是只显示这一块
// （C / S、问答这些接口只给管理员）。不再单独一个「皮肤评级」菜单
// 夜间：19:00 ~ 次日 06:59（影棚 / 狗场关灯那段，画面黑，夜视也只能看个大概）。改这里就行
const NIGHT_FROM_H = 19, NIGHT_TO_H = 7;
const isNightHour = (h: number) => h >= NIGHT_FROM_H || h < NIGHT_TO_H;
const startHourOf = (code: string) => { const m = /_(\d{8})_(\d{2})\d{4}/.exec(code); return m ? Number(m[2]) : null; };

/**
 * 这个任务（一小时）里，它那个 IMU 戴在狗身上几分钟。一只狗两个项圈轮换（另一个在充电座上也在记录），
 * 跟踪表那一行的 devices 里有每个项圈戴着的时段（按分钟比两个项圈的动静判出来的）。
 * 没有 devices（这天只有一个项圈）返回 null：不知道，不显示
 */
function wornMinutes(code: string, durationSec: number | null | undefined,
  devices: { imu: string; spans: [string, string][] }[] | null | undefined): number | null {
  if (!devices?.length) return null;
  const t = parseSampleTime(code, durationSec);
  if (!t || !durationSec) return null;
  const imu = imuOf(code).toLowerCase();
  const dev = devices.find((d) => d.imu.toLowerCase() === imu);
  if (!dev) return 0;
  const a = new Date(`${t.date}T${t.start}`).getTime(), b = a + durationSec * 1000;
  let ms = 0;
  for (const [s0, s1] of dev.spans) {
    const x = new Date(s0.replace(" ", "T")).getTime(), y = new Date(s1.replace(" ", "T")).getTime();
    ms += Math.max(0, Math.min(b, y) - Math.max(a, x));
  }
  return Math.round(ms / 60000);
}

export default function Skin() {
  const role = useAuthStore((s) => s.userInfo?.role);
  if (role !== "admin" && role !== "super_admin") return <SkinPhotosOnly />;
  return <SkinFull />;
}

function SkinPhotosOnly() {
  // 评级标准在右边打开时，照片让出右边那块，不被盖住
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>皮肤照片</Typography.Title>
        <SkinStandardHelp text="评级标准（兽医版，带图）" />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          看完一只狗的全部照片，在它标题栏右边点一档；评错了点「撤销」。各评各的，互相看不到
        </Typography.Text>
      </Space>
      <PhotoGallery album="skin" rating hint="皮肤瘙痒问诊照片，来自素材库 NAS" />
    </div>
  );
}

function SkinFull() {
  const qc = useQueryClient();
  const userInfo = useAuthStore((s) => s.userInfo);
  const { data: opts, isLoading, error } = useQuery({ queryKey: ["skin-options"], queryFn: getSkinOptions });

  // ── 跨标签共享状态 ──
  const [dogName, setDogName] = useState<string | null>(null);
  const [fillDate, setFillDate] = useState<string>(dayjs().format("YYYY-MM-DD"));
  const [filler, setFiller] = useState<string>(userInfo?.display_name || userInfo?.username || "");
  const [imu, setImu] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Answers>({});
  const [qScore, setQScore] = useState<QScore | null>(null);
  const [cIn, setCIn] = useState<CInputs>(EMPTY_C);
  const [cRes, setCRes] = useState<CResult | null>(null);
  // C 输入是从哪来的（ai/human=标注平台，stats=stats.csv，manual=手改），以及从标注平台
  // 拉取时另一个版本的 C 值——保存记录时两个版本一起存，历史里对比模型 vs 人工
  const [cSource, setCSource] = useState<CSource>("manual");
  const [cCompare, setCCompare] = useState<{ ai: { total: number | null; tier: string | null } | null; human: { total: number | null; tier: string | null } | null }>({ ai: null, human: null });
  const [sRes, setSRes] = useState<SResult | null>(null);
  const [sCValue, setSCValue] = useState<number | null>(null);
  const [sCTierHint, setSCTierHint] = useState<string | null>(null);
  // 顶层两大评估模块：照片评估（人工看图评级 + 后续扩展 AI 自动看图评估） / 项圈评估（PM 规则版 + ML 模型版）
  const [skinParams, setSkinParams] = useSearchParams();
  const [mainMode, setMainMode] = useState<"photo" | "collar">(() => {
    const u = skinParams.get("mode");
    if (u === "photo" || u === "collar") return u;
    try {
      const saved = window.localStorage.getItem("smart-label:skin-main-mode");
      return saved === "photo" ? "photo" : "collar";
    } catch {
      return "collar";
    }
  });
  const switchMainMode = (m: "photo" | "collar") => {
    setMainMode(m);
    try { window.localStorage.setItem("smart-label:skin-main-mode", m); } catch {}
  };
  const [photoTab, setPhotoTab] = useState<"manual" | "ai">(() => {
    const u = skinParams.get("photoTab");
    if (u === "ai" || u === "manual") return u;
    try { return window.localStorage.getItem("smart-label:skin-photo-tab") === "ai" ? "ai" : "manual"; } catch { return "manual"; }
  });

  // 项圈评估下分两个版本：PM 版（规则/跟踪/问答/周报）和 ML 版（模型训练/测试）
  const ML_TABS = new Set(["suite-pool", "suite-train", "suite-test", "suite-sim", "suite-timeline", "suite-legacy", "ml-results", "ml-features", "ml-sim", "ml-train", "ml"]);
  const [version, setVersion] = useState<"pm" | "ml">(() => {
    const u = skinParams.get("ver");
    if (u === "ml" || u === "pm") return u;
    try { return window.localStorage.getItem("smart-label:skin-version") === "ml" ? "ml" : "pm"; } catch { return "pm"; }
  });
  // PM 版里再分两块：auto = 每天每只狗自动跑出来的长期跟踪；manual = 自己编数据验算规则
  const [pmMode, setPmMode] = useState<"auto" | "manual">(() => {
    const u = skinParams.get("pmMode");
    if (u === "manual" || u === "auto") return u;
    try { return window.localStorage.getItem("smart-label:skin-pm-mode") === "manual" ? "manual" : "auto"; } catch { return "auto"; }
  });
  const [pmTab, setPmTab] = useState(() => {
    const u = skinParams.get("pmTab");
    if (u) return u;
    try { return window.localStorage.getItem("smart-label:skin-pm-tab") || "tracking"; } catch { return "tracking"; }
  });
  // 跟踪表点「去填问答」时在弹窗里填：看完不填直接关掉也能回到那张表，
  // 不像切 tab 那样把跟踪表的滚动位置和筛选弄丢
  const [qModal, setQModal] = useState(false);
  const [mlTab, setMlTab] = useState(() => {
    const u = skinParams.get("mlTab");
    if (u) return u;
    try { return window.localStorage.getItem("smart-label:skin-ml-tab") || "suite-train"; } catch { return "suite-train"; }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem("smart-label:skin-photo-tab", photoTab);
      window.localStorage.setItem("smart-label:skin-version", version);
      window.localStorage.setItem("smart-label:skin-pm-mode", pmMode);
      window.localStorage.setItem("smart-label:skin-pm-tab", pmTab);
      window.localStorage.setItem("smart-label:skin-ml-tab", mlTab);
    } catch {}
    const next = new URLSearchParams();
    next.set("mode", mainMode);
    if (mainMode === "photo") {
      next.set("photoTab", photoTab);
    } else {
      next.set("ver", version);
      if (version === "pm") {
        next.set("pmMode", pmMode);
        next.set("pmTab", pmTab);
      } else {
        next.set("mlTab", mlTab);
      }
    }
    if (next.toString() !== skinParams.toString()) {
      setSkinParams(next, { replace: true });
    }
  }, [mainMode, photoTab, version, pmMode, pmTab, mlTab, skinParams, setSkinParams]);
  const [suiteRefreshKey, setSuiteRefreshKey] = useState(0);
  const tab = version === "pm" ? pmTab : mlTab;
  // 各 tab 之间跳转（比如 ML 对比 → 填写问答）时顺带切到对应模块与版本
  const AUTO_TABS = new Set(["tracking", "charts", "accuracy", "link", "weekly", "history"]);
  const setTab = (key: string) => {
    if (key === "photos") { switchMainMode("photo"); setPhotoTab("manual"); return; }
    switchMainMode("collar");
    if (ML_TABS.has(key)) { setVersion("ml"); setMlTab(key); return; }
    setVersion("pm");
    setPmMode(AUTO_TABS.has(key) ? "auto" : "manual");
    setPmTab(key);
  };

  // 问答改动 → 实时重算问答分（跟 Gradio 版 .change 一样）
  useEffect(() => {
    if (!opts) return;
    skinQScore(answers).then(setQScore).catch(() => {});
  }, [answers, opts]);
  // C 输入改动 → 实时重算 C 值，并同步到 S 页
  useEffect(() => {
    if (!opts) return;
    skinCScore(cIn).then((r) => { setCRes(r); setSCValue(r.total); setSCTierHint(r.tier); }).catch(() => {});
  }, [cIn, opts]);
  // S 页输入改动 → 重算 S 总分
  useEffect(() => {
    if (!opts) return;
    skinSTotal({ ...answers, c_value: sCValue, c_tier_hint: sCTierHint }).then(setSRes).catch(() => {});
  }, [answers, sCValue, sCTierHint, opts]);

  if (error) return <Alert type="error" showIcon message="AI 服务连不上" description={`皮肤评估的规则/模型在 imu_train/label_service 里，${(error as Error).message}`} />;
  if (isLoading || !opts) return <Spin />;

  const setAnswer = (k: keyof Answers, v: string | null) => {
    setAnswers((prev) => {
      const next = { ...prev, [k]: v };
      // 前置题不是"是"时清掉 5/6 题（PM 规则：不评估、计 0 分）
      if (k === "has_hair_loss" && v !== "是") { next.hair_spot = null; next.hair_diameter = null; }
      return next;
    });
  };

  return (
    <div>
      {/* 顶层两大评估模块：照片评估 / 项圈评估 */}
      <Tabs
        type="card"
        size="middle"
        activeKey={mainMode}
        onChange={(k) => switchMainMode(k as "photo" | "collar")}
        style={{ marginBottom: 12 }}
        items={[
          { key: "photo", label: "📷 照片评估" },
          { key: "collar", label: "📡 项圈评估" },
        ]}
      />

      {mainMode === "photo" ? (
        <Tabs
          activeKey={photoTab}
          onChange={(k) => setPhotoTab(k as "manual" | "ai")}
          items={[
            {
              key: "manual",
              label: "人工看图评估",
              children: (
                <PhotoGallery
                  album="skin"
                  rating
                  hint="皮肤瘙痒问诊照片（来自素材库 NAS）；兽医/人工看图评级后自动同步至「狗档案 → 最新皮肤评估」并作为项圈模型评估真值"
                />
              ),
            },
            {
              key: "ai",
              label: (
                <Space size={6}>
                  <span>AI 自动看图评估</span>
                  <Tag color="blue" style={{ margin: 0, fontSize: 10, lineHeight: "15px", padding: "0 4px" }}>规划中</Tag>
                </Space>
              ),
              children: (
                <Card size="small" style={{ maxWidth: 680 }}>
                  <Space direction="vertical" size={8}>
                    <Typography.Title level={5} style={{ margin: 0 }}>
                      AI 皮肤照片自动评估（待接入）
                    </Typography.Title>
                    <Typography.Text type="secondary">
                      后续将接入视觉大模型 / 皮肤病灶识别模型，对每日皮肤照片自动输出 S0 / S1 / S2 分级、病灶区域标注及与兽医人工评级的差异对照。
                    </Typography.Text>
                    <div>
                      <Button size="small" type="primary" onClick={() => setPhotoTab("manual")}>
                        返回人工看图评估
                      </Button>
                    </div>
                  </Space>
                </Card>
              ),
            },
          ]}
        />
      ) : (
        <>
          <Space style={{ marginBottom: 8 }} wrap>
            <Radio.Group
              optionType="button"
              buttonStyle="solid"
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              options={[
                { label: "PM 版", value: "pm" },
                { label: "ML 版", value: "ml" },
              ]}
            />
            {version === "pm" && (
              <Radio.Group
                optionType="button"
                value={pmMode}
                onChange={(e) => { setPmMode(e.target.value); setPmTab(e.target.value === "auto" ? "tracking" : "q"); }}
                options={[
                  { label: "每日跟踪（自动）", value: "auto" },
                  { label: "手动验证", value: "manual" },
                ]}
              />
            )}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {version === "pm" && pmMode === "auto"
                ? "每天每只狗自动跑出来：IMU 抓挠统计 → C 值（AI 版 / 人工版）→ 要不要问答 → S 总分。长期跟踪看这里。"
                : version === "pm"
                ? "PM 版皮肤评估：问答分 → C 值（IMU 抓挠统计）→ S 总分（C×40% + 皮肤组×35% + 毛发组×25%）。分值规则全部在 imu_train/label_service 里（跟命令行 Gradio 版逐字一致），这里只做界面和记录存储。"
                : "ML 版：基于项圈 IMU 抓挠特征的模型训练、测试对比与热力日历。"}
            </Typography.Text>
          </Space>
          <Tabs
            activeKey={tab}
            onChange={setTab}
            items={(version === "ml" ? [
              { key: "suite-train", label: "模型训练", children: <SkinModelTrainTab onModelChanged={() => setSuiteRefreshKey((k) => k + 1)} /> },
              { key: "suite-test", label: "模型测试", children: <SkinModelTestTab key={suiteRefreshKey} /> },
              { key: "suite-sim", label: "🧪 千犬压力模拟", children: <SkinSimTab onJumpTab={setTab} /> },
              {
                key: "suite-legacy",
                label: "旧版",
                children: (
                  <Tabs
                    size="small"
                    defaultActiveKey="ml-results"
                    items={[
                      { key: "ml-results", label: "ML 结果", children: <MlResults /> },
                      { key: "ml-features", label: "特征维度", children: <MlFeatureTable /> },
                      { key: "ml-sim", label: "模拟（合成数据）", children: <MlSimulate /> },
                      { key: "ml-train", label: "旧模型与训练", children: <MlTraining /> },
                      { key: "ml", label: "逐天调试（老）", children: <MlTab opts={opts} answers={answers} dogName={dogName} onGotoQ={(d, dog) => { setFillDate(d); setDogName(dog); setPmMode("manual"); setVersion("pm"); setPmTab("q"); }} /> },
                    ]}
                  />
                ),
              },
            ] : pmMode === "auto" ? [
              { key: "tracking", label: "每日跟踪表", children: (
                <TrackingTab opts={opts} onGotoQ={(d, dog) => { setFillDate(d); setDogName(dog); setQModal(true); }} />
              ) },
              { key: "charts", label: "趋势图表", children: <ChartsTab /> },
              { key: "accuracy", label: "准确率（对照兽医）", children: <SkinAccuracy /> },
              { key: "link", label: "项目联动（AI vs 人工）", children: (
                <LinkTab opts={opts} onApply={(c, meta) => {
                  setCIn(c); setCSource(meta.source); setCCompare({ ai: meta.ai, human: meta.human });
                  if (meta.fill_date) setFillDate(meta.fill_date); if (meta.dog_name) setDogName(meta.dog_name); setImu(meta.imu); setPmMode("manual"); setPmTab("c");
                }} />
              ) },
              { key: "weekly", label: "周报表", children: <WeeklyTab opts={opts} /> },
              { key: "history", label: "历史记录", children: <HistoryTab /> },
            ] : [
              { key: "q", label: "填写问答", children: (
                <QuestionnaireTab opts={opts} dogName={dogName} setDogName={setDogName} fillDate={fillDate} setFillDate={setFillDate} filler={filler} setFiller={setFiller}
                  answers={answers} setAnswer={setAnswer} qScore={qScore} imu={imu} cRes={cRes} sRes={sRes} cIn={cIn} cSource={cSource} cCompare={cCompare}
                  onSaved={() => qc.invalidateQueries({ queryKey: ["skin-records"] })} goto={setTab} />
              ) },
              { key: "stats", label: "导入IMU统计数据", children: (
                <StatsTab opts={opts} onApply={(c, meta) => { setCIn(c); setCSource("stats"); setCCompare({ ai: null, human: null }); if (meta.fill_date) setFillDate(meta.fill_date); if (meta.dog_name) setDogName(meta.dog_name); setImu(meta.imu); setTab("c"); }} />
              ) },
              { key: "c", label: "C值计算", children: <CTab cIn={cIn} setCIn={(c) => { setCIn(c); setCSource("manual"); }} cRes={cRes} cSource={cSource} cCompare={cCompare} goto={setTab} /> },
              { key: "s", label: "S总分", children: <STab sRes={sRes} sCValue={sCValue} setSCValue={(v) => { setSCValue(v); setSCTierHint(null); }} answers={answers} qScore={qScore} goto={setTab} /> },
            ])}
          />
        </>
      )}

      <Modal
        title={`填写问答 - ${dogName ?? ""} ${fillDate}`}
        open={qModal}
        onCancel={() => setQModal(false)}
        footer={null}
        width={900}
        styles={{ body: { maxHeight: "72vh", overflow: "auto" } }}
        destroyOnClose
      >
        <QuestionnaireTab
          opts={opts} dogName={dogName} setDogName={setDogName} fillDate={fillDate} setFillDate={setFillDate}
          filler={filler} setFiller={setFiller} answers={answers} setAnswer={setAnswer} qScore={qScore}
          imu={imu} cRes={cRes} sRes={sRes} cIn={cIn} cSource={cSource} cCompare={cCompare}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: ["skin-records"] });
            qc.invalidateQueries({ queryKey: ["skin-tracking"] });
            setQModal(false);
          }}
          // 弹窗里的跳转按钮先关弹窗，不然新页面被挡在后面
          goto={(k) => { setQModal(false); setTab(k); }}
        />
      </Modal>
    </div>
  );
}

// ── 填写问答 ────────────────────────────────────────────────────────────

function QuestionnaireTab(p: {
  opts: SkinOptions; dogName: string | null; setDogName: (v: string | null) => void; fillDate: string; setFillDate: (v: string) => void;
  filler: string; setFiller: (v: string) => void; answers: Answers; setAnswer: (k: keyof Answers, v: string | null) => void; qScore: QScore | null;
  imu: string | null; cRes: CResult | null; sRes: SResult | null; cIn: CInputs; cSource: CSource;
  cCompare: { ai: { total: number | null; tier: string | null } | null; human: { total: number | null; tier: string | null } | null };
  onSaved: () => void; goto: (k: string) => void;
}) {
  const { opts, answers, setAnswer, qScore } = p;
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const q = opts.questions;
  const radio = (key: keyof Answers, question: SkinOptions["questions"][keyof SkinOptions["questions"]]) => (
    <div style={{ marginBottom: 12 }}>
      <Typography.Text strong>{question.label}</Typography.Text>
      <Radio.Group value={answers[key] ?? undefined} onChange={(e) => setAnswer(key, e.target.value)} style={{ display: "block", marginTop: 4 }}>
        {(question.options as (string | { text: string; score: number })[]).map((o) => {
          const text = typeof o === "string" ? o : o.text;
          return (
            <Radio key={text} value={text} style={{ display: "block", lineHeight: "28px" }}>
              {text}{typeof o !== "string" && <Typography.Text type="secondary"> （{o.score}分）</Typography.Text>}
            </Radio>
          );
        })}
      </Radio.Group>
    </div>
  );
  const hairLoss = answers.has_hair_loss === "是";

  const save = async () => {
    if (!p.dogName || !p.fillDate || !p.filler) { message.error("请先选择狗狗名字、填表日期、填写人再保存"); return; }
    if (qScore?.missing.length) { message.error(`还有必填题没填：${qScore.missing.join("、")}`); return; }
    setSaving(true);
    try {
      await saveSkinRecord({
        dog_name: p.dogName, fill_date: p.fillDate, filler: p.filler, imu: p.imu,
        has_hair_loss: answers.has_hair_loss ?? null,
        color: qScore?.letters.color || null, odor: qScore?.letters.odor || null, lesion: qScore?.letters.lesion || null,
        hair_spot: qScore?.letters.hair_spot || null, hair_diameter: qScore?.letters.hair_diameter || null, coat: qScore?.letters.coat || null,
        q_score: qScore?.total ?? null, c_value: p.cRes?.total ?? null, c_tier: p.cRes?.tier ?? null,
        s_total: p.sRes?.total ?? null, s_tier: p.sRes?.s_tier ?? null, c_inputs: p.cIn, confirm_overwrite: confirm,
        c_source: p.cSource,
        c_value_ai: p.cCompare.ai?.total ?? null, c_tier_ai: p.cCompare.ai?.tier ?? null,
        c_value_human: p.cCompare.human?.total ?? null, c_tier_human: p.cCompare.human?.tier ?? null,
      });
      message.success(confirm ? "已覆盖旧记录" : "已保存新记录");
      setConfirm(false);
      p.onSaved();
    } catch {
      /* 409 等错误 request.ts 已弹出 msg */
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
      <div style={{ flex: 1, minWidth: 420 }}>
        <Space wrap style={{ marginBottom: 12 }}>
          <Select placeholder="狗狗名字" style={{ width: 180 }} value={p.dogName ?? undefined} onChange={p.setDogName} options={opts.dog_names.map((d) => ({ value: d, label: d }))} allowClear showSearch />
          <DatePicker value={p.fillDate ? dayjs(p.fillDate) : null} onChange={(d) => p.setFillDate(d ? d.format("YYYY-MM-DD") : "")} placeholder="填表日期" />
          <Input placeholder="填写人" style={{ width: 140 }} value={p.filler} onChange={(e) => p.setFiller(e.target.value)} />
          {p.imu && <Tag>机位 {p.imu}</Tag>}
        </Space>
        <Typography.Title level={5}>一、前置问题</Typography.Title>
        {radio("has_hair_loss", q.has_hair_loss)}
        <Typography.Title level={5}>二、皮肤色泽 / 三、体味 / 四、皮肤损伤</Typography.Title>
        {radio("color", q.color)}
        {radio("odor", q.odor)}
        {radio("lesion", q.lesion)}
        <Typography.Title level={5}>五、毛发状态</Typography.Title>
        {hairLoss && radio("hair_spot", q.hair_spot)}
        {hairLoss && radio("hair_diameter", q.hair_diameter)}
        {!hairLoss && <Typography.Text type="secondary">前置问题选「是」才评估秃毛分布/秃毛面积（否则这两项计 0 分）</Typography.Text>}
        {radio("coat", q.coat)}
      </div>
      <div style={{ width: 380 }}>
        <Descriptions title={<span>问答分数：<b style={{ fontSize: 20 }}>{qScore ? qScore.total : "—"}</b></span>} column={1} size="small" bordered>
          <Descriptions.Item label="皮肤颜色 / 体味 / 皮损">{qScore ? `${qScore.items.color} / ${qScore.items.odor} / ${qScore.items.lesion}` : "—"}</Descriptions.Item>
          <Descriptions.Item label={`皮肤状态组小计 ×${opts.weights.skin_group}`}>{qScore ? `${qScore.skin_group_raw} → ${qScore.skin_group_score.toFixed(2)}` : "—"}</Descriptions.Item>
          <Descriptions.Item label="秃毛分布 / 秃毛面积 / 整体毛质">{qScore ? `${qScore.items.spot} / ${qScore.items.diameter} / ${qScore.items.coat}${qScore.hair_questions_counted ? "" : "（前两项未评估计0）"}` : "—"}</Descriptions.Item>
          <Descriptions.Item label={`毛发状态组小计 ×${opts.weights.hair_group}`}>{qScore ? `${qScore.hair_group_raw} → ${qScore.hair_group_score.toFixed(2)}` : "—"}</Descriptions.Item>
        </Descriptions>
        {!!qScore?.red_flag_items.length && (
          <Alert style={{ marginTop: 8 }} type="warning" showIcon message={`🚩 「${qScore.red_flag_items.join("、")}」选了满分选项——算 S 总分时不看加权总分、直接判 S2`} />
        )}
        {!!qScore?.missing.length && <Typography.Text type="secondary" style={{ display: "block", marginTop: 8 }}>还没填：{qScore.missing.join("、")}</Typography.Text>}
        <Space direction="vertical" style={{ width: "100%", marginTop: 12 }}>
          <Checkbox checked={confirm} onChange={(e) => setConfirm(e.target.checked)}>确认覆盖已有的同名记录（同狗/同日期/同填写人）</Checkbox>
          <Button type="primary" block loading={saving} onClick={save}>保存记录</Button>
          <Button block onClick={() => p.goto("s")}>问答填完了，回 PM 版「S总分」看结果</Button>
          <Button block onClick={() => p.goto("ml")}>问答填完了，回「ML版对比」用模型 B 预测</Button>
        </Space>
      </div>
    </div>
  );
}

// ── 导入 IMU 统计数据 ───────────────────────────────────────────────────

// ── 趋势图表：跟跟踪表共用同一套筛选条件（localStorage 同一个 key），只看图 ──

function ChartsTab() {
  const { f, setFilter, dataRange, offRange, alignToProjects } = useTrackFilter();
  const { data, isFetching } = useQuery({
    queryKey: ["skin-tracking", f.from, f.to, f.cPrefer],
    queryFn: () => skinDailyTracking({ date_from: f.from, date_to: f.to, c_prefer: f.cPrefer === "ai" ? "ai" : "human" }),
    refetchOnWindowFocus: false,
  });
  const all = data?.rows ?? [];
  const metaRows = all.filter((r) => matchDogMeta(r, f));
  const rows = metaRows.filter((r) => f.dogs.length === 0 || f.dogs.includes(r.dog_name));
  // 趋势图每个点上写不写数值：默认写；狗多时数字会挤，可以关掉（记在这台浏览器里）
  const [showValues, setShowValues] = useState<boolean>(() => {
    try { return localStorage.getItem("skin-chart-values") !== "0"; } catch { return true; }
  });
  // AI 抓挠次数图：当天 + 基线 / 只看当天 / 只看基线（记在这台浏览器里）
  const [baseMode, setBaseMode] = useState<"both" | "none" | "only">(() => {
    try { const v = localStorage.getItem("skin-chart-baseline"); return v === "none" || v === "only" ? v : "both"; } catch { return "both"; }
  });
  const pickBaseMode = (v: "both" | "none" | "only") => {
    setBaseMode(v);
    try { localStorage.setItem("skin-chart-baseline", v); } catch { /* 存不了就只管这一次 */ }
  };
  const toggleValues = (v: boolean) => {
    setShowValues(v);
    try { localStorage.setItem("skin-chart-values", v ? "1" : "0"); } catch { /* 存不了就只管这一次 */ }
  };

  // 每只狗一组概览数字：多少天、平均/最高 C、几天 C2、最近一天什么样
  const summary = useMemo(() => {
    const m = new Map<string, TrackingRow[]>();
    for (const r of rows) m.set(r.dog_name, [...(m.get(r.dog_name) ?? []), r]);
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([dog, rs]) => {
      const cs = rs.map((r) => r.c_value).filter((v): v is number => v != null);
      const sorted = [...rs].sort((a, b) => a.date.localeCompare(b.date));
      const last = sorted[sorted.length - 1];
      return {
        dog,
        meta: dogMetaText(rs[0]),
        days: rs.length,
        avgC: cs.length ? cs.reduce((a, b) => a + b, 0) / cs.length : null,
        maxC: cs.length ? Math.max(...cs) : null,
        c2Days: rs.filter((r) => r.c_tier === "C2").length,
        needQ: rs.filter((r) => r.question_triggered).length,
        last,
      };
    });
  }, [rows]);

  return (
    <div>
      <Space wrap style={{ marginBottom: 12 }}>
        <DatePicker.RangePicker
          value={[dayjs(f.from), dayjs(f.to)]}
          // 自己动过日期就不再自动跟着项目走了，尊重用户的选择
          onChange={(v) => v && v[0] && v[1] && setFilter({ from: v[0].format("YYYY-MM-DD"), to: v[1].format("YYYY-MM-DD"), autoRange: false })}
          allowClear={false}
        />
        {offRange && (
          <Tooltip title={`标注平台上现在有任务的数据是 ${dataRange?.date_from} ~ ${dataRange?.date_to}。这张表的行来自历史算过的结果，项目删了行还在，所以两边可能对不上`}>
            <Button size="small" onClick={alignToProjects}>
              跟项目对齐
            </Button>
          </Tooltip>
        )}
        <Select
          mode="multiple"
          allowClear
          placeholder="全部狗"
          showSearch
          style={{ width: 240 }}
          value={f.dogs}
          onChange={(v) => setFilter({ dogs: v })}
          options={dogOptions(metaRows)}
          maxTagCount="responsive"
        />
        <DogMetaFilter rows={all} value={f} onChange={setFilter} />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          跟「每日跟踪表」共用筛选条件，两边改一处另一处也跟着变。
        </Typography.Text>
      </Space>

      {isFetching && !all.length ? <Spin /> : null}
      {!isFetching && !all.length ? (
        <Alert type="info" showIcon message="这段日期还没有数据，先去「项目联动」点一次「重新拉取」" />
      ) : null}

      {summary.length > 0 && (
        // 一只狗一行，一张表：几只狗放在一起才好比，点表头排序
        <Table
          size="small"
          rowKey="dog"
          pagination={false}
          style={{ marginBottom: 16 }}
          scroll={{ x: "max-content" }}
          dataSource={summary}
          columns={[
            {
              title: "狗", dataIndex: "dog", fixed: "left" as const,
              sorter: (a: typeof summary[number], b: typeof summary[number]) => a.dog.localeCompare(b.dog, "zh"),
              render: (_: unknown, sm: typeof summary[number]) => (
                <Tooltip title="点一下只看这只狗的曲线；再点回到全部">
                  <div style={{ cursor: "pointer" }} onClick={() => setFilter({ dogs: f.dogs.length === 1 && f.dogs[0] === sm.dog ? [] : [sm.dog] })}>
                    <b><DogInfoPopover name={sm.dog} /></b>
                    {sm.meta && <div style={{ fontSize: 11, color: "#888", whiteSpace: "nowrap" }}>{sm.meta}</div>}
                  </div>
                </Tooltip>
              ),
            },
            { title: "有数据天数", dataIndex: "days", align: "right" as const, sorter: (a: typeof summary[number], b: typeof summary[number]) => a.days - b.days },
            {
              title: "平均 C", dataIndex: "avgC", align: "right" as const,
              sorter: (a: typeof summary[number], b: typeof summary[number]) => (a.avgC ?? -1) - (b.avgC ?? -1),
              render: (v: number | null) => fmt(v, 1),
            },
            {
              title: "最高 C", dataIndex: "maxC", align: "right" as const,
              sorter: (a: typeof summary[number], b: typeof summary[number]) => (a.maxC ?? -1) - (b.maxC ?? -1),
              render: (v: number | null) => v ?? "—",
            },
            {
              title: "C2 天数", dataIndex: "c2Days", align: "right" as const, defaultSortOrder: "descend" as const,
              sorter: (a: typeof summary[number], b: typeof summary[number]) => a.c2Days - b.c2Days || (a.avgC ?? 0) - (b.avgC ?? 0),
              render: (v: number, sm: typeof summary[number]) => (v ? <Tag color="red">{v} 天 / {sm.days}</Tag> : 0),
            },
            {
              title: "需要问答", dataIndex: "needQ", align: "right" as const,
              sorter: (a: typeof summary[number], b: typeof summary[number]) => a.needQ - b.needQ,
              render: (v: number) => `${v} 天`,
            },
            {
              title: "最近一天", render: (_: unknown, sm: typeof summary[number]) =>
                sm.last ? (
                  <span style={{ whiteSpace: "nowrap" }}>
                    {sm.last.date} · C {sm.last.c_value ?? "—"} <Tag color={tierColor(sm.last.c_tier)}>{sm.last.c_tier ?? "—"}</Tag>
                  </span>
                ) : "—",
            },
          ]}
        />
      )}

      {rows.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          <Space size={6}>
            <Switch size="small" checked={showValues} onChange={toggleValues} />
            <Typography.Text>节点显示数值</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>狗多、数字挤在一起时可以关掉；也可以点图例只留几只狗</Typography.Text>
          </Space>
        </div>
      )}
      {rows.length > 0 &&
        METRICS.map((m) => (
          <div key={m.value} style={{ marginBottom: 20 }}>
            <Typography.Text strong>{m.value === "count" && baseMode === "only" ? "AI 抓挠次数 · 基线" : m.label}</Typography.Text>
            {m.value === "count" && (
              <Segmented
                size="small"
                style={{ marginLeft: 8 }}
                value={baseMode}
                onChange={(v) => pickBaseMode(v as "both" | "none" | "only")}
                options={[
                  { label: "当天 + 基线", value: "both" },
                  { label: "只看当天", value: "none" },
                  { label: "只看基线", value: "only" },
                ]}
              />
            )}
            <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
              {m.value === "count" && (baseMode === "only"
                ? "基线 = 这只狗别的日子（佩戴够 12 小时的）AI 次数的中位数；C 值里的「变化幅度」就是拿当天跟它比"
                : "模型预测的次数，还在提升阶段、会多报" + (baseMode === "both" ? "；虚线是基线（这只狗别的日子的中位数），C 值里的「变化幅度」就是跟它比出来的" : ""))}
              {m.value === "count_human" && "人看视频确认的抓挠次数（「待定」不算）；没人审核的那天空着。只审了一部分时间的那天会偏低，跟踪表里标了「部分」"}
              {m.value === "c" && "0–30 是 C0，30–50 是 C1，50 以上是 C2；红旗信号会直接判 C2"}
              {m.value === "s" && "有问答记录的用含问答的 S，没有的用不填问答的下限值"}
              {m.value === "photo" && "看皮肤照片评的档（兽医评过的以兽医为准，没有就取几个人的共识）；看不清 / 没评的那天空着"}
            </Typography.Text>
            <TrendChart rows={rows} metric={m.value} height={220} showValues={showValues} baselineMode={m.value === "count" ? baseMode : "both"} />
          </div>
        ))}
      <TierDistribution rows={rows} />
    </div>
  );
}

/**
 * 「项目联动」和「每日跟踪表」有什么区别——两边的问号都开这一个。
 *
 * 为什么用弹窗不用悬浮提示：这是个对比，左右两栏对着看才说得清；而悬浮提示
 * 鼠标一动就没了，读到一半得重新悬停。短句子用悬浮提示很好，成段的对比不行。
 *
 * 为什么两边共用一个：说明本身就是"这两个的关系"，写两份迟早会改一份忘一份，
 * 到时候两边说的话对不上，比没有说明更糟。
 */
function TabsHelp() {
  const [open, setOpen] = useState(false);
  const cell: React.CSSProperties = { verticalAlign: "top", padding: "8px 12px" };
  return (
    <>
      <QuestionCircleOutlined style={{ cursor: "pointer" }} onClick={() => setOpen(true)} />
      <Modal open={open} onCancel={() => setOpen(false)} footer={null} width={620}
             title="项目联动 和 每日跟踪表，有什么区别">
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr style={{ borderBottom: "1px solid rgba(128,128,128,.3)" }}>
              <th style={{ ...cell, width: "50%", textAlign: "left" }}>项目联动</th>
              <th style={{ ...cell, width: "50%", textAlign: "left" }}>每日跟踪表</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td style={cell}><b>算</b></td>
              <td style={cell}><b>看</b></td>
            </tr>
            <tr>
              <td style={cell}>把标注里的「抓挠」片段按天聚合，算完存到服务器</td>
              <td style={cell}>读那份存下来的结果，一行 = 一天一只狗</td>
            </tr>
            <tr>
              <td style={cell}>AI 版 / 人工版并排对比，挑一个用</td>
              <td style={cell}>长期走势、填问答、算 S 总分</td>
            </tr>
            <tr>
              <td style={cell}>标注改了 → 在这里点「全部重新算」</td>
              <td style={cell}>这一页<b>不会自己重算</b></td>
            </tr>
          </tbody>
        </table>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 16, marginBottom: 0 }}>
          一句话：<b>项目联动是产地，每日跟踪表是货架。</b>
          数字只在项目联动那边生产，跟踪表只负责摆出来看。
          <br />
          <br />
          <b>AI 版</b> = 预标注的原始结果，人改过也不受影响；<b>人工版</b> = 任务里当前的片段。
          「人工完整」= 当天任务都通过了，「部分」= 有的还没审、数字偏低。
          <br />
          基线用<b>所有算过的天</b>算，不只是当前选的日期范围——所以删掉几天会让剩下那些天的 C 值跟着变。
        </Typography.Paragraph>
      </Modal>
    </>
  );
}

// ── 每日跟踪表：一行 = (日期, 狗)，长期看每只狗的走势 ────────────────────

const TRACK_FILTER_KEY = "skin-tracking-filter";
const loadTrackFilter = (): {
  from: string;
  to: string;
  onlyTriggered: boolean;
  dogs: string[];
  sites?: string[];
  rooms?: string[];
  breeds?: string[];
  /**
   * 这张表看哪一版：
   *   ai      一律用 AI 版 —— 线上就是纯 AI，没有人工审核这一环
   *   human   人工版优先，没有才用 AI 版 —— "人最后定了什么"
   *   compare 两版并排 + 差值 —— 看模型准不准、差在哪
   */
  cPrefer: "human" | "ai" | "compare";
  /** 日期还没被用户自己调过：跟着"标注平台上现在有任务的范围"走 */
  autoRange?: boolean;
} => {
  try {
    const raw = localStorage.getItem(TRACK_FILTER_KEY);
    if (raw) return JSON.parse(raw);
  } catch { /* 用默认值 */ }
  return {
    from: dayjs().subtract(29, "day").format("YYYY-MM-DD"),
    to: dayjs().format("YYYY-MM-DD"),
    onlyTriggered: false,
    dogs: [] as string[],
    cPrefer: "human" as const,
    // 没存过筛选：等 /skin/data-range 回来，用"现在真的有任务的范围"覆盖上面
    // 那个近 30 天。上面的值只是它没回来之前的占位
    autoRange: true,
  };
};

/**
 * 清理存下来的日统计。
 *
 * 为什么要单独确认一次：基线是这只狗「所有算过的天」的中位数，删掉一部分天，
 * 剩下那些天的 C 值会跟着变。所以默认只清「已经没有任务的天」——那些天本来
 * 也复看不了、算不出人工版，留着只是噪声；按日期范围硬删是会动基线的操作，
 * 单独勾一下，并且先 dry_run 数一遍给人看。
 */
function PurgeStatsButton({ from, to, onDone }: { from: string; to: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [onlyOrphan, setOnlyOrphan] = useState(true);
  const [useRange, setUseRange] = useState(false);
  const [preview, setPreview] = useState<{ deleted: number; dates: string[] } | null>(null);
  const [busy, setBusy] = useState(false);

  const body = () => ({
    date_from: useRange ? from : null,
    date_to: useRange ? to : null,
    only_orphan: onlyOrphan,
  });

  useEffect(() => {
    if (!open) return;
    let dead = false;
    setPreview(null);
    purgeSkinDailyStats({ ...body(), dry_run: true }).then((r) => {
      if (!dead) setPreview(r);
    });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, onlyOrphan, useRange, from, to]);

  const run = async () => {
    setBusy(true);
    try {
      const r = await purgeSkinDailyStats(body());
      message.success(`已清理 ${r.deleted} 行，涉及 ${r.dates.length} 天`);
      setOpen(false);
      onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {/* 解释写在弹窗里是不够的：这是个红色的危险按钮，人得先点开才知道它干什么，
          而"点开看看"对红按钮来说本身就是个心理门槛。放上去就有。 */}
      <Tooltip
        title={
          <>
            删掉「项目联动」算完存下来的日统计行（跟踪表和趋势图看的就是这张表）。
            <br />
            典型用处：删过项目之后，表里还留着那些天的行——数据源没了，数字却还在。
            <br />
            点开会先算一遍要删几行、涉及哪几天，确认了才删。
          </>
        }
      >
        <Button size="small" danger onClick={() => setOpen(true)}>
          清理历史结果
        </Button>
      </Tooltip>
      <Modal
        open={open}
        title="清理存下来的日统计"
        onCancel={() => setOpen(false)}
        okText={preview?.deleted ? `删除 ${preview.deleted} 行` : "没有要删的"}
        okButtonProps={{ danger: true, disabled: !preview?.deleted, loading: busy }}
        onOk={run}
        width={560}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          跟踪表和趋势图的行就是这张表——「项目联动」点「重新拉取」时算完存下来的。
          删项目不会动它，所以会看到早就没有项目的日子。
        </Typography.Paragraph>
        <Space direction="vertical">
          <Checkbox checked={onlyOrphan} onChange={(e) => setOnlyOrphan(e.target.checked)}>
            只清「已经没有任务的天」（推荐）
          </Checkbox>
          <Checkbox checked={useRange} onChange={(e) => setUseRange(e.target.checked)}>
            只清当前日期范围内的（{from} ~ {to}）；不勾就是全部历史
          </Checkbox>
        </Space>
        {!onlyOrphan && (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 12 }}
            message="这样会删到还有任务的天"
            description="基线是这只狗「所有算过的天」的中位数，删掉一部分天，剩下那些天的 C 值会跟着变。真要删的话，删完记得回「项目联动」重新拉取一次。"
          />
        )}
        <div style={{ marginTop: 12 }}>
          {preview == null ? (
            <Spin size="small" />
          ) : preview.deleted === 0 ? (
            <Typography.Text type="secondary">没有符合条件的记录</Typography.Text>
          ) : (
            <Typography.Text>
              会删掉 <b>{preview.deleted}</b> 行，涉及 <b>{preview.dates.length}</b> 天：
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {" "}
                {preview.dates.slice(0, 8).join("、")}
                {preview.dates.length > 8 ? `…（共 ${preview.dates.length} 天）` : ""}
              </Typography.Text>
            </Typography.Text>
          )}
        </div>
      </Modal>
    </>
  );
}

/**
 * 跟踪表/趋势图共用的筛选条件（同一个 localStorage key）。
 *
 * 日期默认跟着「标注平台上现在有任务的范围」走：这两张表的行来自
 * skin_daily_stats——「项目联动」算完存下来的历史结果，项目删了行还在，
 * 不框一下就会看到一堆早就没有项目的日子，让人以为数据是凭空冒出来的。
 * 用户自己动过日期之后就不再自动跟了（autoRange=false）。
 */
function useTrackFilter() {
  const [f, setF] = useState(loadTrackFilter);
  const setFilter = (patch: Partial<ReturnType<typeof loadTrackFilter>>) =>
    setF((prev) => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(TRACK_FILTER_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  const { data: dataRange } = useQuery({ queryKey: ["skin-data-range"], queryFn: getSkinDataRange });
  useEffect(() => {
    if (!dataRange?.date_from || !dataRange.date_to) return;
    setF((prev) => {
      if (!prev.autoRange) return prev;
      const next = { ...prev, from: dataRange.date_from!, to: dataRange.date_to! };
      try { localStorage.setItem(TRACK_FILTER_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, [dataRange]);
  const offRange =
    !!dataRange?.date_from && !!dataRange.date_to && (f.from !== dataRange.date_from || f.to !== dataRange.date_to);
  const alignToProjects = () =>
    dataRange?.date_from && dataRange.date_to &&
    setFilter({ from: dataRange.date_from, to: dataRange.date_to, autoRange: true });
  return { f, setF, setFilter, dataRange, offRange, alignToProjects };
}

// 复看进度（看过 / 抓挠已确认 / 整份已通过）记在浏览器本地，按任务 id 存。
// 这几件事都是"我这个人做到哪了"，不是任务本身的状态，没必要落库；只留最近
// 这些条，免得无限长下去。
const VIEWED_KEY = "smart-label:skin-viewed";
const SCRATCH_OK_KEY = "smart-label:skin-scratch-ok";
const APPROVED_KEY = "smart-label:skin-approved";
const MARKS_MAX = 3000;

function loadTaskMarks(key: string): Set<number> {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x) => typeof x === "number") : []);
  } catch {
    return new Set();
  }
}

function saveTaskMark(key: string, prev: Set<number>, taskId: number): Set<number> {
  const next = new Set(prev).add(taskId);
  try {
    // Set 保持插入顺序，超了就从最早的开始丢
    const arr = [...next];
    localStorage.setItem(key, JSON.stringify(arr.slice(-MARKS_MAX)));
  } catch { /* 存不进去就算了，页面照常用 */ }
  return next;
}

function TrackingTab(p: { opts: SkinOptions; onGotoQ: (date: string, dog: string) => void }) {
  const userId = useAuthStore((st) => st.userInfo?.id);
  const role = useAuthStore((st) => st.userInfo?.role);
  const { f, setFilter, dataRange, offRange, alignToProjects } = useTrackFilter();
  // 排序记住：这张表就是拿来"找哪天最不对劲"的，换个页面回来重置成默认，
  // 等于每次都得重排一遍
  const trackSort = usePersistedSort("skin-tracking-sort");
  // 「挑一段复看」那张表同理，而且更需要——按待确认数排完，关掉再打开还是那个
  // 顺序，可以接着往下做
  const pickSort = usePersistedSort("skin-pick-sort");
  // 「这一段还要不要看」现在得同时读两列（人工复看 + 疑似片段）自己在心里合并。
  // 直接给个结论：抓挠都认过了、候选也没有待确认的，这一段就算复看完了
  // 「抓挠这一类复核完了」：任务上记着（谁登录都看得到）/ 本机刚点过还没刷新 / AI 标的抓挠每段都有人确认或判了待定
  const scratchDone = (t: TrackingRow["tasks_detail"][number]) =>
    t.status === "APPROVED" || !!t.scratch_checked_at || approved.has(t.task_id) || scratchOk.has(t.task_id) ||
    (t.scratch_segments > 0 && t.scratch_unreviewed === 0);
  const reviewDone = (t: TrackingRow["tasks_detail"][number]) => scratchDone(t) && t.cand_pending === 0;
  const [onlyTodo, setOnlyTodo] = useState(false);
  // 挑一段：只看戴在狗身上的那几小时（另一个项圈在充电座上的那几小时不用看）、只看白天 / 夜间。记在本机
  const [onlyWorn, setOnlyWornState] = useState(() => { try { return localStorage.getItem("smart-label:skin-pick-worn") !== "0"; } catch { return true; } });
  const setOnlyWorn = (v: boolean) => { setOnlyWornState(v); try { localStorage.setItem("smart-label:skin-pick-worn", v ? "1" : "0"); } catch { /* ignore */ } };
  const [dayPart, setDayPartState] = useState<"all" | "day" | "night">(() => {
    try { return (localStorage.getItem("smart-label:skin-pick-daypart") as "all" | "day" | "night") || "all"; } catch { return "all"; }
  });
  const setDayPart = (v: "all" | "day" | "night") => { setDayPartState(v); try { localStorage.setItem("smart-label:skin-pick-daypart", v); } catch { /* ignore */ } };
  // 列宽也让人自己拖：写死的宽度总有几列挤成两行、另几列空着半格，
  // 而且不同的人关心的列不一样，没有一套宽度能同时合适
  const trackWidth = useResizableColumns("skin-tracking-widths-v2");
  const pickWidth = useResizableColumns("skin-pick-widths");

  const [photoFor, setPhotoFor] = useState<TrackingRow | null>(null);
  const standardInset = useStandardInset();
  const trackQc = useQueryClient();
  // 只记 (日期, 狗) 这个 key，行数据每次从最新查询结果里取——存整行的话，
  // 标完回来这份是打开弹窗那一刻的快照，改了什么都看不见，非刷新页面不可
  const [checkKey, setCheckKey] = useState<{ date: string; dog_name: string } | null>(null);
  // 复看标注直接在这一页开工作台，关掉就回到跟踪表——跳去任务页的话关掉会落在
  // 任务列表，还得自己切回来
  const [wsTask, setWsTask] = useState<Task | null>(null);
  const [wsLabels, setWsLabels] = useState<LabelDefinition[]>([]);
  const [wsLoading, setWsLoading] = useState<number | null>(null);
  // 看过哪几个时段，列表里标出来，好接着往下看。记到 localStorage：
  // 复看是分好几次做的，切去别的页面再回来不该从头再认一遍哪些看过了
  const [viewed, setViewed] = useState<Set<number>>(() => loadTaskMarks(VIEWED_KEY));
  const openWorkspace = async (taskId: number) => {
    setWsLoading(taskId);
    try {
      const t = await getTask(taskId);
      setWsLabels(await listLabels(t.project_id));
      setWsTask(t);
      setViewed((prev) => saveTaskMark(VIEWED_KEY, prev, taskId));
      // 故意不关时段选择弹窗：工作台盖在它上面，关掉工作台就露出列表，
      // 可以接着看下一个时段，不用从跟踪表重新点进来
    } finally {
      setWsLoading(null);
    }
  };
  // 复看的时候就地确认，不用再跑去任务页认领、提交，再去审核页通过一遍。
  // 只给管理员/超管：别的角色后端本来也不让自己标自己审。
  const canConfirm = role === "admin" || role === "super_admin";
  const [confirming, setConfirming] = useState<number | null>(null);
  // 复看过/确认过哪几个时段，跟「已看过」一样记到 localStorage，切走再回来还在
  const [scratchOk, setScratchOk] = useState<Set<number>>(() => loadTaskMarks(SCRATCH_OK_KEY));
  const [approved, setApproved] = useState<Set<number>>(() => loadTaskMarks(APPROVED_KEY));

  // 这天这只狗底下的任务都在同一个项目里，标签按项目取一次就够。
  // 打开工作台时已经把这个项目的标签拉下来了（wsLabels），能用就不再多一次请求——
  // 复看是一段接一段点的，每次都白等一个往返
  const scratchIdsOf = async (projectId: number) => {
    const cached = wsLabels.length && wsTask?.project_id === projectId ? wsLabels : null;
    const all = cached ?? (await listLabels(projectId));
    return all.filter((l) => l.display_name === "抓挠" || l.code === "抓挠").map((l) => l.id);
  };

  /** 「抓挠没标错」：只确认抓挠这一类的 AI 片段，别的类别和候选都不动 */
  const confirmScratch = async (task: Task) => {
    setConfirming(task.id);
    try {
      const r = await confirmScratchOnly(task, await scratchIdsOf(task.project_id), userId);
      setScratchOk((prev) => saveTaskMark(SCRATCH_OK_KEY, prev, task.id));
      // 记到任务上：别的管理员在跟踪表里也看得到复核进度
      await markScratchChecked(task.id).catch(() => {});
      // 重算这一天不等它：那一步要把当天所有样本的 AI 结果从 NAS 上读一遍，
      // 几秒起步，而它只影响跟踪表里的数字——复看的人这会儿要的是"下一段"。
      // 放到后台跑，算完自己刷新；这一段自己的状态（抓挠已确认）上面已经记下了
      if (checkFor?.date) {
        const day = checkFor.date;
        void (async () => {
          try {
            await skinLinkStats({ date_from: day, date_to: day });
            await refetch();
          } catch {
            // 后台重算失败不打扰复看的人；下次拉取/关掉工作台时还会再算
          }
        })();
      }
      // 确认完任务已经放回待认领，工作台里那份状态得跟上（不然底部按钮
      // 还按"标注中"渲染）
      setWsTask((cur) => (cur && cur.id === task.id ? { ...cur, status: "PENDING_ASSIGN", locked_by: null } : cur));
      // 0 段有好几种意思，含糊一句「之前就确认过了」看着像刚才白干了——
      // 尤其是刚在「疑似片段」里改完一堆类别的时候。说清楚是哪一种，
      // 并且明确这一段已经记成「抓挠已确认」了
      message.success(
        r.confirmed
          ? `已确认 ${r.confirmed} 段抓挠`
          : r.total === 0
            ? "这段里 AI 没标出抓挠，已记为「抓挠已确认」"
            : r.already && !r.uncertain
              ? `这 ${r.already} 段抓挠之前已经确认过，没有新的要确认`
              : r.uncertain && !r.already
                ? `这段的 ${r.uncertain} 段抓挠都标成了待定，没有可确认的`
                : `没有新的要确认（已确认 ${r.already} 段、待定 ${r.uncertain} 段）`
      );
    } catch (e) {
      message.error(`确认失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setConfirming(null);
    }
  };

  /** 「整份通过」：连活动/睡觉一起认，任务就此审核通过 */
  const approveTask = async (task: Task, date?: string) => {
    setConfirming(task.id);
    try {
      await approveWholeTask(task, userId);
      setApproved((prev) => saveTaskMark(APPROVED_KEY, prev, task.id));
      await markScratchChecked(task.id).catch(() => {});
      // 通过之后这天的「人工版」数字才会变（联动只认已提交/已通过的任务），
      // 顺手只重算这一天再刷新跟踪表
      if (date) {
        await skinLinkStats({ date_from: date, date_to: date });
        await refetch();
      }
      message.success(date ? "已通过，这天的数字已重算" : "已通过");
    } catch (e) {
      message.error(`通过失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setConfirming(null);
    }
  };
  const { data, isFetching, refetch } = useQuery({
    queryKey: ["skin-tracking", f.from, f.to, f.cPrefer],
    queryFn: () => skinDailyTracking({ date_from: f.from, date_to: f.to, c_prefer: f.cPrefer === "ai" ? "ai" : "human" }),
    refetchOnWindowFocus: false,
  });
  const all = data?.rows ?? [];
  const metaRows = all.filter((r) => matchDogMeta(r, f));
  const rows = metaRows.filter(
    (r) => (!f.onlyTriggered || r.question_triggered) && (f.dogs.length === 0 || f.dogs.includes(r.dog_name))
  );
  // 弹窗里那张表始终跟着最新查询结果走，标完回来数字就是新的
  const checkFor = checkKey ? all.find((r) => r.date === checkKey.date && r.dog_name === checkKey.dog_name) ?? null : null;

  // 一天的复核进度：只算项圈戴在狗身上的那几段（充电座上那几小时的抓挠不是这只狗的，不用看）
  const reviewProgress = (r: TrackingRow) => {
    const need = (r.tasks_detail ?? []).filter((t) => wornMinutes(t.sample_code, t.video_duration_sec, r.devices) !== 0);
    const doneTasks = need.filter(reviewDone);
    const who = [...new Set(need.map((t) => t.scratch_checked_by).filter((x): x is string => !!x))];
    return { need, done: doneTasks.length, who };
  };
  const reviewRatio = (r: TrackingRow) => {
    const { need, done } = reviewProgress(r);
    return need.length ? done / need.length : -1;
  };
  const sTag = (s: TrackingRow["s_no_q"]) =>
    s && s.total != null ? (
      <span>
        {s.total} <Tag color={tierColor(s.s_tier)}>{s.s_tier}</Tag>
      </span>
    ) : (
      <Typography.Text type="secondary">—</Typography.Text>
    );

  return (
    <div>
      <Space wrap style={{ marginBottom: 8 }}>
        <DatePicker.RangePicker
          value={[dayjs(f.from), dayjs(f.to)]}
          // 自己动过日期就不再自动跟着项目走了，尊重用户的选择
          onChange={(v) => v && v[0] && v[1] && setFilter({ from: v[0].format("YYYY-MM-DD"), to: v[1].format("YYYY-MM-DD"), autoRange: false })}
          allowClear={false}
        />
        {offRange && (
          <Tooltip title={`标注平台上现在有任务的数据是 ${dataRange?.date_from} ~ ${dataRange?.date_to}。这张表的行来自历史算过的结果，项目删了行还在，所以两边可能对不上`}>
            <Button size="small" onClick={alignToProjects}>
              跟项目对齐
            </Button>
          </Tooltip>
        )}
        <Select
          mode="multiple"
          allowClear
          placeholder="全部狗"
          showSearch
          style={{ width: 220 }}
          value={f.dogs}
          onChange={(v) => setFilter({ dogs: v })}
          options={dogOptions(metaRows)}
          maxTagCount="responsive"
        />
        <DogMetaFilter rows={all} value={f} onChange={setFilter} />
        <Checkbox checked={f.onlyTriggered} onChange={(e) => setFilter({ onlyTriggered: e.target.checked })}>
          只看需要问答的
        </Checkbox>
        {/* 线上是纯 AI，没有人工审核这一环；采集期只审了一部分天的话，两版混在
            一列里趋势是断的（今天人工 30、明天 AI 70，看着像暴涨，其实是换了口径） */}
        <Tooltip title="只看 AI 版 = 线上口径（线上没有人工审核这一环）；人工版优先 = 人最后定了什么；对比 = 两版并排看差多少，判断模型准不准">
          <Radio.Group
            size="small"
            optionType="button"
            value={f.cPrefer ?? "human"}
            onChange={(e) => setFilter({ cPrefer: e.target.value })}
            options={[
              { label: "只看 AI 版", value: "ai" },
              { label: "人工版优先", value: "human" },
              { label: "对比 AI / 人工", value: "compare" },
            ]}
          />
        </Tooltip>
        <Button loading={isFetching} onClick={() => refetch()}>刷新</Button>
        {trackWidth.hasCustom && (
          <Tooltip title="列宽是拖出来的，记在这台电脑上。拖乱了点这里回到默认">
            <Button size="small" type="link" onClick={trackWidth.reset}>
              恢复列宽
            </Button>
          </Tooltip>
        )}
        {role === "super_admin" && <PurgeStatsButton from={f.from} to={f.to} onDone={() => refetch()} />}
        {/* 说明收进问号：它是"第一次用读一遍、之后再也不看"的东西，
            常驻在这儿只会挤掉真正要看的表。 */}
        <TabsHelp />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          共 {rows.length} 行 / {new Set(rows.map((r) => r.dog_name)).size} 只狗。C 值来自「项目联动」存下来的结果
          （
          {f.cPrefer === "ai"
            ? "一律用 AI 版，跟线上口径一致"
            : f.cPrefer === "compare"
              ? "两版并排对比，C 值那列取人工版优先"
              : "人工版优先，没有就用 AI 版"}
          ）；
          C 到 {(data?.trigger_tiers ?? ["C1", "C2"]).join(" / ")} 才需要做问答。
        </Typography.Text>
      </Space>
      {(data?.warnings?.length ?? 0) > 0 && (
        <Alert type="warning" showIcon style={{ marginBottom: 8 }} message={data!.warnings.join("；")} />
      )}
      <Table
        size="small"
        rowKey={(r: TrackingRow) => `${r.date}-${r.imu}`}
        loading={isFetching && !data}
        dataSource={rows}
        pagination={{ pageSize: 30, showSizeChanger: true }}
        scroll={{ x: "max-content" }}
        onChange={trackSort.onTableChange}
        components={trackWidth.components}
        tableLayout={trackWidth.tableLayout}
        columns={trackWidth.applyResize<TrackingRow>(trackSort.applySort<TrackingRow>([
          // 日期、狗钉在左边，照片评级、操作钉在右边：右边开着评级标准、页面变窄时，中间的列左右滑，
          // 这几列一直看得到（不然「去评级」「去填问答」被挤到看不见的地方）
          { title: "日期", dataIndex: "date", width: 104, fixed: "left" as const, sorter: (a: TrackingRow, b: TrackingRow) => a.date.localeCompare(b.date), defaultSortOrder: "descend" as const },
          {
            title: "狗",
            width: 150,
            fixed: "left" as const,
            // PM 那边的狗名是「品种-名字」，全写出来再加机位号就三行了。列表里
            // 只留名字（一眼能认），品种和机位号放 tooltip
            render: (_: unknown, r: TrackingRow) => {
              const short = r.dog_name.includes("-") ? r.dog_name.split("-").slice(-1)[0] : r.dog_name;
              return (
                <div>
                  <DogInfoPopover name={r.dog_name}>
                    <Tooltip title={`${r.dog_name}（${r.imu}）`}>
                      <span style={{ whiteSpace: "nowrap" }}>{short}</span>
                    </Tooltip>
                  </DogInfoPopover>
                  {/* 重点护理：管理员点星标 / 取消；别人只看得到星 */}
                  {(r.care_focus || ((role === "admin" || role === "super_admin") && r.dog_id)) && (
                    <Tooltip title={r.care_focus ? "重点护理（点一下取消）" : "标成重点护理：上面勾「只看重点护理」就只剩这几只"}>
                      <span
                        style={{ marginLeft: 4, cursor: role === "admin" || role === "super_admin" ? "pointer" : undefined, color: r.care_focus ? "#faad14" : "#666" }}
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (!(role === "admin" || role === "super_admin") || !r.dog_id) return;
                          await setDogCareFocus(r.dog_id, !r.care_focus);
                          message.success(r.care_focus ? `${short} 取消重点护理` : `${short} 标成重点护理`);
                          void trackQc.invalidateQueries({ queryKey: ["skin-tracking"] });
                        }}
                      >{r.care_focus ? "★" : "☆"}</span>
                    </Tooltip>
                  )}
                  {dogMetaText(r) && (
                    <div style={{ fontSize: 11, color: "#888", whiteSpace: "nowrap" }}>{dogMetaText(r)}</div>
                  )}
                  {/* 两个项圈轮换：当天哪段戴的哪个 */}
                  {r.devices?.length ? <DeviceTimeline day={r.date} devices={r.devices} /> : null}
                </div>
              );
            },
          },
          {
            title: "有效佩戴",
            key: "wear",
            width: 88,
            sorter: (a: TrackingRow, b: TrackingRow) =>
              ((a.stats?.valid_wear_hours as number) ?? 0) - ((b.stats?.valid_wear_hours as number) ?? 0),
            // 佩戴不够的天抓挠次数天然偏低，不看这个列会把"没戴够"误读成"不痒了"
            render: (_: unknown, r: TrackingRow) => {
              const h = r.stats?.valid_wear_hours as number | undefined;
              const flag = r.stats?.data_quality_flag as string | undefined;
              if (h == null) return "—";
              const good = flag === "good";
              return (
                <Tooltip title={good ? "佩戴 ≥12 小时，数据够用" : "佩戴不足 12 小时，这天的抓挠次数天然偏低，别当成「不痒了」；基线也不会采用这天"}>
                  <Space size={2} wrap>
                    <span>{fmt(h, 1)} h</span>
                    {!good && <Tag color="orange">{flag === "partial" ? "偏少" : "不足"}</Tag>}
                  </Space>
                </Tooltip>
              );
            },
          },
          {
            title: "AI 抓挠 次数/时长",
            key: "scratch",
            width: 108,
            sorter: (a: TrackingRow, b: TrackingRow) =>
              (((a.scratch_ai ?? a.stats)?.event_count as number) ?? 0) - (((b.scratch_ai ?? b.stats)?.event_count as number) ?? 0),
            render: (_: unknown, r: TrackingRow) => {
              const st = r.scratch_ai ?? r.stats;
              const n = st?.event_count as number | undefined;
              const m = st?.total_duration_min as number | undefined;
              if (n == null) return "—";
              return (
                <Tooltip {...EXPLAIN_TOOLTIP} title={<ScratchExplain r={r} />}>
                  <span>{`${n} 次 / ${fmt(m, 1)} 分`}</span>
                </Tooltip>
              );
            },
          },
          {
            // 抓挠模型还在提升，AI 次数不能直接拿去回答兽医「这只狗一天抓几次」。
            // 这一列是人看视频定下来的数，并标明人看了几小时、同样这几小时 AI 报了几次
            title: "人工审核 抓挠",
            key: "scratch_human",
            width: 132,
            sorter: (a: TrackingRow, b: TrackingRow) =>
              (a.scratch_review?.human_count ?? -1) - (b.scratch_review?.human_count ?? -1),
            render: (_: unknown, r: TrackingRow) => {
              const v = r.scratch_review;
              if (!v || (!v.reviewed_hours && v.human_count == null)) {
                return (
                  <Tooltip title="这天还没有人审核过（没有提交 / 通过的任务），只有 AI 的数">
                    <Typography.Text type="secondary">未审核</Typography.Text>
                  </Tooltip>
                );
              }
              const wear = r.stats?.valid_wear_hours as number | undefined;
              const partial = wear != null && v.reviewed_hours < wear * 0.9;
              return (
                <Tooltip
                  {...EXPLAIN_TOOLTIP}
                  title={
                    <div style={{ fontSize: 12 }}>
                      <div>人工审核：{v.human_count ?? "—"} 次 / {fmt(v.human_duration_min, 1)} 分钟（人看视频定下来的抓挠，「待定」的不算）</div>
                      <div>人看过 {v.reviewed_hours} 小时（{v.reviewed_tasks}/{v.total_tasks} 个任务已提交或已通过）{wear != null ? `，当天有效佩戴 ${fmt(wear, 1)} 小时` : ""}</div>
                      <div>同样这 {v.reviewed_hours} 小时里 AI 报了 {v.ai_count_in_reviewed} 次（全天 AI {v.ai_count ?? "—"} 次）</div>
                      {partial && <div style={{ color: "#faad14" }}>只审了一部分时间：没审的那几小时不在人工次数里，全天真实次数会比这个多</div>}
                      <div style={{ color: "#999" }}>人工次数取自上次「重新拉取」，之后新提交的任务要再拉一次才算进来</div>
                    </div>
                  }
                >
                  <div>
                    <Space size={2} wrap>
                      <b>{`${v.human_count ?? "—"} 次 / ${fmt(v.human_duration_min, 1)} 分`}</b>
                      {partial && <Tag color="orange">部分</Tag>}
                    </Space>
                    <div style={{ fontSize: 11, color: "#888", whiteSpace: "nowrap" }}>
                      审 {v.reviewed_hours}h · 同时段 AI {v.ai_count_in_reviewed}
                    </div>
                  </div>
                </Tooltip>
              );
            },
          },
          {
            title: "基线",
            width: 124,
            render: (_: unknown, r: TrackingRow) =>
              r.n_baseline_days ? (
                <Tooltip title={`${r.n_baseline_days} 天历史的中位数；C 值里的「变化幅度」就是拿当天跟它比`}>
                  <Typography.Text type="secondary" style={{ whiteSpace: "nowrap" }}>{r.baseline_count} 次 / {fmt(r.baseline_duration_min, 1)} 分</Typography.Text>
                </Tooltip>
              ) : (
                <Tooltip title="还没有基线，变化幅度那 30 分不计，C 值上限只有 70">
                  <Tag>无基线</Tag>
                </Tooltip>
              ),
          },
          {
            title: "C 值",
            key: "c",
            width: 108,
            sorter: (a: TrackingRow, b: TrackingRow) => (a.c_value ?? -1) - (b.c_value ?? -1),
            render: (_: unknown, r: TrackingRow) =>
              r.c_value == null ? "—" : (
                <Tooltip {...EXPLAIN_TOOLTIP} title={<CExplain side={r.c_source === "human" ? r.c_human : r.c_ai} source={r.c_source} />}>
                  <Space size={4}>
                    <b>{r.c_value}</b>
                    <Tag color={tierColor(r.c_tier)}>{r.c_tier}</Tag>
                    {/* 锁死 AI 版时每行都是 AI，这个标签就是噪声 */}
                    {f.cPrefer !== "ai" && <Tag>{r.c_source === "human" ? "人工" : "AI"}</Tag>}
                  </Space>
                </Tooltip>
              ),
          },
          // 对比列只在「对比」模式出现：另外两个模式各自只关心一版，摆着它
          // 只会把人拉回"到底该看哪个数"的困惑
          ...(f.cPrefer !== "compare"
            ? []
            : [
                {
                  title: "AI / 人工（Δ）",
                  width: 118,
                  render: (_: unknown, r: TrackingRow) => (
                    <Tooltip {...EXPLAIN_TOOLTIP} title={<DeltaExplain r={r} />}>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {r.c_ai?.c_value ?? "—"} / {r.c_human?.c_value ?? "—"}
                        {r.delta_c != null && (
                          <span style={{ color: Math.abs(r.delta_c) >= 10 ? "#ff4d4f" : undefined }}>
                            （Δ{r.delta_c > 0 ? "+" : ""}
                            {r.delta_c}）
                          </span>
                        )}
                      </Typography.Text>
                    </Tooltip>
                  ),
                },
              ]),
          {
            title: "问答",
            width: 136,
            // 没触发就整个留空：48 行里大半是 C0，每行都挂个「不必问答」全是噪音，
            // 一眼扫过去只想看到哪几天真的要去问
            render: (_: unknown, r: TrackingRow) => {
              if (!r.question_triggered && !r.has_answers) return <Typography.Text type="secondary">—</Typography.Text>;
              return (
                <Space size={4}>
                  {r.question_triggered && <Tag color="orange">需要问答</Tag>}
                  {r.has_answers ? (
                    <Tooltip title={`填写人：${r.filler ?? "-"}，问答分 ${r.q_score ?? "-"}`}>
                      <Tag color="green">已填</Tag>
                    </Tooltip>
                  ) : (
                    <Tag color="red">未填</Tag>
                  )}
                </Space>
              );
            },
          },
          {
            // 两列并一列（上 = 不填问答，下 = 含问答）：省出一列宽，整张表不用左右拉
            title: (
              <Tooltip title="上：不填问答的 S 总分；下：含问答的 S 总分（填了问答才有）">
                <span style={{ cursor: "help" }}>S 总分<br /><span style={{ fontSize: 11, fontWeight: 400, opacity: 0.7 }}>不填 / 含问答</span></span>
              </Tooltip>
            ),
            key: "s_no_q",
            width: 118,
            sorter: (a: TrackingRow, b: TrackingRow) => (a.s_no_q?.total ?? -1) - (b.s_no_q?.total ?? -1),
            render: (_: unknown, r: TrackingRow) => (
              <div style={{ lineHeight: 1.9, whiteSpace: "nowrap" }}>
                <Tooltip {...EXPLAIN_TOOLTIP} title={<SExplain s={r.s_no_q} withQ={false} />}>
                  <div>{sTag(r.s_no_q)}</div>
                </Tooltip>
                {r.s_with_q && (
                  <Tooltip {...EXPLAIN_TOOLTIP} title={<SExplain s={r.s_with_q} withQ />}>
                    <div>{sTag(r.s_with_q)}</div>
                  </Tooltip>
                )}
              </div>
            ),
          },
          {
            title: (
              <Tooltip title="ML 版：模型 A 预测 C 档、模型 B 预测 S 档（有问卷的天会用上问卷）。跟 PM 规则是两套独立的方法，放一起对照；准不准看「准确率」标签页（拿兽医照片评级当标准）。「重新拉取」时一起算">
                ML（C / S）
              </Tooltip>
            ),
            key: "ml",
            width: 92,
            render: (_: unknown, r: TrackingRow) => {
              const m = r.ml;
              if (!m) return <Typography.Text type="secondary">—</Typography.Text>;
              if (!m.s_tier) return <Tooltip title={m.reason}><Typography.Text type="secondary">不出</Typography.Text></Tooltip>;
              const pct = (p?: Record<string, number>) =>
                p ? Object.entries(p).map(([k, v]) => `${k} ${Math.round(v * 100)}%`).join(" · ") : "";
              const pmS = (r.s_with_q ?? r.s_no_q)?.s_tier;
              return (
                <Tooltip title={
                  <div style={{ fontSize: 12 }}>
                    <div>模型 A（C 档）：{pct(m.c_proba)}</div>
                    <div>模型 B（S 档）：{pct(m.s_proba)}{m.used_questionnaire ? "（用上了问卷）" : "（没问卷）"}</div>
                    <div style={{ opacity: 0.7 }}>模型 B 用的是{m.model_b === "real" ? "兽医评级训练的版本" : "合成数据训练的版本"}</div>
                  </div>
                }>
                  <span style={{ whiteSpace: "nowrap" }}>
                    <Tag color={tierColor(m.c_tier)} style={{ marginRight: 2 }}>{m.c_tier}</Tag>
                    <Tag color={tierColor(m.s_tier)} style={{ marginRight: 0 }}>{m.s_tier}</Tag>
                    {pmS && pmS !== m.s_tier && <Typography.Text type="warning" style={{ fontSize: 11, marginLeft: 2 }}>≠PM</Typography.Text>}
                  </span>
                </Tooltip>
              );
            },
          },
          {
            title: (
              <Tooltip title="这天要复核的小时段（项圈戴在狗身上的那几段）里复核完了几段：抓挠确认过（「抓挠确认无误」/「整份通过」，或者 AI 标的抓挠每段都有人确认或判了待定），疑似片段也没有待确认的。点进去挑一段看">
                <span style={{ cursor: "help" }}>抓挠复核</span>
              </Tooltip>
            ),
            key: "review",
            width: 128,
            sorter: (a: TrackingRow, b: TrackingRow) => reviewRatio(a) - reviewRatio(b),
            render: (_: unknown, r: TrackingRow) => {
              if (!r.tasks_detail?.length) {
                // 这一页的行来自 IMU 日统计，每天每只狗都有；能不能复看得这天在标注平台上有任务
                return (
                  <Tooltip title="这天这只狗在标注平台上还没有任务，没得可看。要么样本还没扫进来，要么扫进来了还没建任务（去「项目」里给这天建任务）">
                    <Typography.Text type="secondary">—</Typography.Text>
                  </Tooltip>
                );
              }
              const { need, done, who } = reviewProgress(r);
              const full = need.length > 0 && done === need.length;
              return (
                <Tooltip title={
                  <div style={{ fontSize: 12 }}>
                    <div>要复核 {need.length} 段，复核完 {done} 段{full ? "：这天复核完了" : ""}</div>
                    {who.length > 0 && <div>复核人：{who.join("、")}</div>}
                    <div style={{ opacity: 0.7 }}>点开挑一段去看</div>
                  </div>
                }>
                  <div style={{ cursor: "pointer", minWidth: 96 }} onClick={() => setCheckKey({ date: r.date, dog_name: r.dog_name })}>
                    {full ? (
                      <Tag color="success" style={{ marginRight: 0 }}>✓ 复核完 {need.length} 段</Tag>
                    ) : (
                      <>
                        <Typography.Link style={{ fontSize: 12 }}>{done} / {need.length} 段</Typography.Link>
                        <Progress percent={need.length ? Math.round((done / need.length) * 100) : 0} size="small" showInfo={false} style={{ margin: 0, lineHeight: 1 }} />
                      </>
                    )}
                  </div>
                </Tooltip>
              );
            },
          },
          {
            title: (
              <Tooltip title="兽医 / 实习生看这天照片评的级（「皮肤照片」标签页，或者点这里直接评）。几个人不一致取最重的；跟 S 档不一样标黄，提醒回头看看是算法还是照片判断有偏差">
                照片评级
              </Tooltip>
            ),
            key: "photo_grade",
            width: 120,
            fixed: "right" as const,
            sorter: (a: TrackingRow, b: TrackingRow) => (a.photo_grade ?? "").localeCompare(b.photo_grade ?? ""),
            render: (_: unknown, r: TrackingRow) => {
              if (!r.photo_count) return <Typography.Text type="secondary">—</Typography.Text>;
              const rs = r.photo_ratings ?? [];
              // 「照片」那一列并进来了：张数写在这里，点了一样打开照片
              const n = <Typography.Text type="secondary" style={{ fontSize: 11, marginLeft: 4 }}>{r.photo_count} 张</Typography.Text>;
              if (!rs.length) {
                return <span style={{ whiteSpace: "nowrap" }}><Button size="small" type="link" style={{ padding: 0 }} onClick={() => setPhotoFor(r)}>去评级</Button>{n}</span>;
              }
              const color = { S0: "green", S1: "gold", S2: "red" } as const;
              const sTier = (r.s_with_q ?? r.s_no_q)?.s_tier ?? null;
              const differ = !!(r.photo_grade && sTier && r.photo_grade !== sTier);
              return (
                <Tooltip
                  title={
                    <div style={{ fontSize: 12 }}>
                      {rs.map((x, i) => (
                        <div key={i}>{x.user_name}：{x.grade === "unsure" ? "看不清" : x.grade}{x.note ? `（${x.note}）` : ""}</div>
                      ))}
                      {differ && <div style={{ marginTop: 4 }}>照片评 {r.photo_grade}，算法 S 档 {sTier}：不一致</div>}
                    </div>
                  }
                >
                  <Space size={2} style={{ cursor: "pointer" }} onClick={() => setPhotoFor(r)}>
                    {r.photo_grade ? <Tag color={color[r.photo_grade]} style={{ marginRight: 0 }}>{r.photo_grade}</Tag> : <Tag>看不清</Tag>}
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>{rs.length}人·{r.photo_count}张</Typography.Text>
                    {differ && <Tag color="warning" style={{ marginRight: 0 }}>≠{sTier}</Tag>}
                  </Space>
                </Tooltip>
              );
            },
          },
          {
            title: "操作",
            fixed: "right" as const,
            width: 110,
            render: (_: unknown, r: TrackingRow) => {
              // 只有「需要问答」或者已经填过的才给入口
              if (!r.question_triggered && !r.has_answers) return <Typography.Text type="secondary">—</Typography.Text>;
              return (
                <Space size={4}>
                  <Button size="small" type={r.question_triggered && !r.has_answers ? "primary" : "link"} onClick={() => p.onGotoQ(r.date, r.dog_name)}>
                    {r.has_answers ? "改问答" : "去填问答"}
                  </Button>
                  {/* 填错了、或者只是随手测试填的，删掉整份重新填一遍，
                      比在表单里一项项改回去干净 */}
                  {r.has_answers && r.record_id != null && (
                    <Popconfirm
                      title="清空这天的问答？"
                      description="这份记录会被删掉，S 总分（含问答）跟着没有，可以重新填一遍"
                      okButtonProps={{ danger: true }}
                      onConfirm={async () => {
                        await deleteSkinRecord(r.record_id as number);
                        await refetch();
                        message.success("已清空，可以重新填了");
                      }}
                    >
                      <Button size="small" type="link" danger>
                        清空
                      </Button>
                    </Popconfirm>
                  )}
                </Space>
              );
            },
          },
        ]))}
      />
      <AnnotationWorkspace
        task={wsTask}
        labels={wsLabels}
        focusLabelName="抓挠"
        hideCandidates
        readOnly={!(wsTask?.status === "IN_PROGRESS" && wsTask?.locked_by === userId)}
        onClose={() => {
          setWsTask(null);
          // 在工作台里确认/改类别/标待定之后，这一天的数字和复看进度都变了；
          // 关掉就顺手重算这一天再刷新，别让人以为"改了没生效"
          void (async () => {
            if (checkKey?.date) await skinLinkStats({ date_from: checkKey.date, date_to: checkKey.date }).catch(() => {});
            refetch();
          })();
        }}
        onSubmitted={() => setWsTask(null)}
        // 两个结论都给：只认抓挠 / 连活动睡觉一起认。名字写清楚各自认的是什么
        approveText="整份通过"
        confirmScratchText="抓挠确认无误"
        onConfirmScratch={
          canConfirm && wsTask && wsTask.status !== "APPROVED"
            ? async () => {
                await confirmScratch(wsTask);
                // 确认完这一段的活就干完了，直接回到挑段落的列表接着看下一段，
                // 不用再手动点 X（「整份通过」本来就是这么做的）
                setWsTask(null);
              }
            : undefined
        }
        onApprove={
          canConfirm && wsTask && wsTask.status !== "APPROVED"
            ? async () => {
                await approveTask(wsTask, checkFor?.date);
                setWsTask(null);
              }
            : undefined
        }
        // 已通过的任务锁死了，要改只能退回重标（内容会带到新一轮）
        onReopen={
          canConfirm && wsTask && wsTask.status === "APPROVED"
            ? async () => {
                await reopenTask(wsTask.id, "复看抓挠时发现要改");
                setWsTask(await getTask(wsTask.id));
                message.success("已退回重标，可以点「认领并修改」接着改了");
              }
            : undefined
        }
        // 发现 AI 标错了几段，就地认领改，改完再确认
        onClaim={
          canConfirm && wsTask && (wsTask.status === "PENDING_ASSIGN" || wsTask.status === "REJECTED")
            ? async () => {
                await claimTask(wsTask.id);
                // 认领接口只回任务本身，不带样本简介（狗名/样本名/时长）——直接拿它
                // 覆盖的话标题上那几个标签会整排消失。重新取一次，getTask 带简介
                setWsTask(await getTask(wsTask.id));
              }
            : undefined
        }
      />
      <Modal
        title={`${checkKey?.date ?? ""} ${checkKey?.dog_name ?? ""} —— 挑一段去复看抓挠`}
        open={checkKey != null}
        onCancel={() => setCheckKey(null)}
        footer={null}
        // 一天最多二十几行，一行要放"时间段 + 段数 + 状态 + 三个操作"，
        // 720 挤得时间段要折行；给到 1000 上限一屏宽，一行一行看着不累
        width="min(1360px, 96vw)"
      >
        {/* 原来这里是七行说明。写得再对，也是每次打开都占掉半屏、而且只有
            第一次有用的东西——留一句话，细节收进问号里 */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {(() => {
              // 顺手把「还剩几段」写出来：不然得自己数一遍绿标签
              const all = checkFor?.tasks_detail ?? [];
              const done = all.filter(reviewDone).length;
              const pr = checkFor ? reviewProgress(checkFor) : null;
              const who = pr?.who.length ? `（复核人：${pr.who.join("、")}）` : "";
              return all.length
                ? pr && pr.need.length !== all.length
                  ? `共 ${all.length} 段（戴在狗身上的 ${pr.need.length} 段），复核完 ${pr.done}${who} · `
                  : `共 ${all.length} 段，复核完 ${done}${who} · `
                : "";
            })()}
            挑一段点「查看标注」进工作台核对，看完在工作台底部下结论{" "}
            <Tooltip
              title={
                <div style={{ lineHeight: 1.8, maxWidth: 460 }}>
                  这天按小时段分成了好几个任务。点进去片段列表已经筛好「抓挠」，逐条跳转/循环看视频就能核对是不是真有这么多；
                  关掉工作台回到这个列表，接着看下一段。
                  <br />
                  <br />
                  <b>抓挠确认无误</b>：只认这几段抓挠标得对。不碰活动/睡觉，也不碰「疑似片段」候选，任务还是待认领。
                  <br />
                  <b>整份通过</b>：连活动/睡觉一起认，任务就此审核通过——跟踪表里「人工版」的次数/时长只有走这一步才会变。
                  <br />
                  <br />
                  这张表只管挑段落；状态列记着哪些看过、哪些已经确认过了。
                </div>
              }
            >
              <QuestionCircleOutlined style={{ cursor: "help" }} />
            </Tooltip>
          </Typography.Text>
          <Space size={8}>
            <Checkbox checked={onlyTodo} onChange={(e) => setOnlyTodo(e.target.checked)}>
              只看还要审的
            </Checkbox>
            {!!checkFor?.devices?.length && (
              <Tooltip title="一只狗两个项圈轮换，另一个在充电座上也在记录。那几小时的「抓挠」不是这只狗的，不用看">
                <Checkbox checked={onlyWorn} onChange={(e) => setOnlyWorn(e.target.checked)}>只看戴在狗身上的</Checkbox>
              </Tooltip>
            )}
            <Segmented size="small" value={dayPart} onChange={(v) => setDayPart(v as "all" | "day" | "night")}
              options={[{ value: "all", label: "全天" }, { value: "day", label: "☀ 白天" }, { value: "night", label: "🌙 夜间" }]} />
            {pickWidth.hasCustom && (
              <Button size="small" type="link" onClick={pickWidth.reset}>
                恢复列宽
              </Button>
            )}
          </Space>
        </div>
        <Table<TrackingRow["tasks_detail"][number]>
          size="small"
          rowKey="task_id"
          dataSource={(checkFor?.tasks_detail ?? []).filter((t) => {
            if (onlyTodo && reviewDone(t)) return false;
            if (onlyWorn && wornMinutes(t.sample_code, t.video_duration_sec, checkFor?.devices) === 0) return false;
            const h = startHourOf(t.sample_code);
            if (dayPart !== "all" && h != null && isNightHour(h) !== (dayPart === "night")) return false;
            return true;
          })}
          pagination={false}
          // 拖出来的列宽要生效，表格得是固定布局——scroll.x 一给 antd 就切过去了
          scroll={{ y: "60vh", x: "max-content" }}
          onChange={pickSort.onTableChange}
          components={pickWidth.components}
          tableLayout={pickWidth.tableLayout}
          columns={pickWidth.applyResize<TrackingRow["tasks_detail"][number]>(
            pickSort.applySort<TrackingRow["tasks_detail"][number]>([
            {
              title: "时间段",
              key: "range",
              // 「09:00:00 ~ 09:59:59」实测 150 出头，220 是拍脑袋定的
              width: 175,
              // 按一天里的时刻排（0 点 → 24 点），同一时刻再按样本编号（不同 IMU 那几路挨在一起）。
              // 排序跟着 pickSort 记在本机，下次打开还是这个顺序
              sorter: (a, b) => {
                const ta = sampleDisplayName(a.sample_code, a.video_duration_sec, null);
                const tb = sampleDisplayName(b.sample_code, b.video_duration_sec, null);
                return ta.localeCompare(tb) || a.sample_code.localeCompare(b.sample_code);
              },
              // 「09:00:14 ~ 10:00:00」不能折成三行，宽度给够并且不许换行
              render: (_: unknown, t) => (
                <span style={{ whiteSpace: "nowrap" }}>
                  {(() => { const h = startHourOf(t.sample_code); return h == null ? null : (
                    <Tooltip title={isNightHour(h) ? `夜间（${NIGHT_FROM_H}:00 ~ 次日 ${NIGHT_TO_H}:00）：画面黑，看不清时用夜视` : "白天"}>
                      <span style={{ marginRight: 4 }}>{isNightHour(h) ? "🌙" : "☀"}</span>
                    </Tooltip>); })()}
                  {sampleDisplayName(t.sample_code, t.video_duration_sec, null)}
                </span>
              ),
            },
            {
              title: "佩戴",
              key: "worn",
              width: 120,
              sorter: (a, b) => (wornMinutes(a.sample_code, a.video_duration_sec, checkFor?.devices) ?? -1)
                - (wornMinutes(b.sample_code, b.video_duration_sec, checkFor?.devices) ?? -1),
              render: (_: unknown, t) => {
                const imu = imuOf(t.sample_code).toUpperCase();
                const w = wornMinutes(t.sample_code, t.video_duration_sec, checkFor?.devices);
                const full = Math.round((t.video_duration_sec ?? 3600) / 60);
                return (
                  <Space size={4}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>{imu}</Typography.Text>
                    {w == null ? null : w === 0 ? (
                      <Tooltip title="这一小时这个项圈不在狗身上（在充电座上 / 没戴）：这里的抓挠不是这只狗的"><Tag style={{ marginRight: 0 }}>充电座上</Tag></Tooltip>
                    ) : w >= full - 5 ? (
                      <Tag color="green" style={{ marginRight: 0 }}>戴着</Tag>
                    ) : (
                      <Tooltip title={`这一小时里这个项圈戴着 ${w} 分钟，中间换了项圈`}><Tag color="gold" style={{ marginRight: 0 }}>戴 {w} 分</Tag></Tooltip>
                    )}
                  </Space>
                );
              },
            },
            {
              // 放在最前面：进来第一眼要看的就是"哪些还没弄完"
              title: "复看",
              key: "review_done",
              width: 90,
              sorter: (a, b) => Number(reviewDone(a)) - Number(reviewDone(b)),
              render: (_: unknown, t) =>
                reviewDone(t) ? (
                  <Tooltip title={`抓挠片段都确认过了，疑似片段也没有待确认的——这一段不用再看了${t.scratch_checked_by ? `（${t.scratch_checked_by} ${dayjs(t.scratch_checked_at).format("MM-DD HH:mm")}）` : ""}`}>
                    <Tag color="success">已完成</Tag>
                  </Tooltip>
                ) : t.cand_pending > 0 && scratchDone(t) ? (
                  <Tooltip title={`抓挠已经认过了，但还有 ${t.cand_pending} 条「疑似片段」没判断`}>
                    <Tag color="warning">还差候选</Tag>
                  </Tooltip>
                ) : viewed.has(t.task_id) ? (
                  <Tooltip title="打开看过，还没下结论">
                    <Tag color="processing">查看中</Tag>
                  </Tooltip>
                ) : (
                  <Tag>没看过</Tag>
                ),
            },
            {
              title: "抓挠片段",
              key: "scratch_segments",
              width: 100,
              sorter: (a, b) => a.scratch_segments - b.scratch_segments,
              defaultSortOrder: "descend" as const,
              render: (_: unknown, t) =>
                t.scratch_segments ? <Tag color="red">{t.scratch_segments} 段</Tag> : <Typography.Text type="secondary">0</Typography.Text>,
            },
            {
              // 叫「任务状态」跟右边「人工复看」区分开：一个是任务在流程里走到哪，
              // 一个是我这一趟看了什么。以前都叫「状态」，很容易混
              title: (
                <Tooltip title="任务在标注流程里的状态。「抓挠确认无误」只认抓挠这一类，认完会把任务放回待认领——别的类别（活动/睡觉…）还没人审，谁都可以接着标。要连它们一起认、把任务关掉，用「整份通过」">
                  <span style={{ cursor: "help" }}>任务状态</span>
                </Tooltip>
              ),
              key: "status",
              width: 100,
              dataIndex: "status",
              render: (v: string) => <TaskStatusTag status={v as never} />,
            },
            {
              title: "人工复看",
              key: "review",
              // 复看进度（已看过/抓挠已确认/整份已通过）本来是右边一个没有标题的
              // 独立列。表头空着，看上去就像「人工复看」横跨了两列、宽得离谱。
              // 它俩说的是同一件事（这一段我看到哪了），并成一列
              width: 240,
              // 光看「9 段」不知道人看过没有、看完是什么结论。这几个数就是结论：
              // 确认了几段、改走几段（比如其实是甩身体）、待定几段（三种原因分开写）
              render: (_: unknown, t) => {
                const un = t.uncertain_no_view + t.uncertain_ambiguous + t.uncertain_needs_split;
                // 「我看到哪了」这个进度标签跟结论放一起：以前它在右边一个没有
                // 标题的独立列里，白占一列还看不出跟谁是一伙的
                const progress =
                  approved.has(t.task_id) || t.status === "APPROVED" ? (
                    <Tag color="green">整份已通过</Tag>
                  ) : scratchOk.has(t.task_id) || t.scratch_checked_at ? (
                    <Tag color="cyan">抓挠已确认</Tag>
                  ) : viewed.has(t.task_id) ? (
                    <Tag color="blue">已看过</Tag>
                  ) : null;
                if (!t.confirmed && !t.relabeled && !un) {
                  // 这一段 AI 根本没标出抓挠：不存在"没复看"这回事，也没有几段可数。
                  // 人认过了就是「确认没有抓挠」——跟有片段时的「抓挠已确认」对应，
                  // 一格里只留一个结论，不要「没有抓挠片段 + 抓挠已确认」这样两条
                  // 各说一半
                  if (t.scratch_segments === 0) {
                    if (approved.has(t.task_id) || t.status === "APPROVED") return progress;
                    if (scratchOk.has(t.task_id) || t.scratch_checked_at) {
                      return (
                        <Tooltip title="这一段 AI 没标出抓挠，人看过、确认确实没有">
                          <Tag color="cyan">确认没有抓挠</Tag>
                        </Tooltip>
                      );
                    }
                    return (
                      <Space size={4} wrap>
                        <Typography.Text type="secondary">没有抓挠片段</Typography.Text>
                        {progress}
                      </Space>
                    );
                  }
                  return (
                    <Space size={4} wrap>
                      <Typography.Text type="secondary">未复看</Typography.Text>
                      {progress}
                    </Space>
                  );
                }
                return (
                  <Space size={4} wrap>
                    {progress}
                    {t.confirmed > 0 && <Tag color="green">确认 {t.confirmed}</Tag>}
                    {t.relabeled > 0 && (
                      <Tooltip title="本来是 AI 标的抓挠，人看完改成了别的类别（比如甩身体）">
                        <Tag color="blue">改走 {t.relabeled}</Tag>
                      </Tooltip>
                    )}
                    {t.uncertain_no_view > 0 && (
                      <Tooltip title="画面里没拍到狗，无从判断；不进训练集，也不算人定的抓挠">
                        <Tag color="purple">没画面 {t.uncertain_no_view}</Tag>
                      </Tooltip>
                    )}
                    {t.uncertain_ambiguous > 0 && (
                      <Tooltip title="拍到了但像抓挠又不太像（可能被遮挡）；不进训练集，也不算人定的抓挠。换个人/换个视角也许还能定，值得再看">
                        <Tag color="purple">看不清 {t.uncertain_ambiguous}</Tag>
                      </Tooltip>
                    )}
                    {t.uncertain_needs_split > 0 && (
                      <Tooltip title="确实是抓挠，只是这段里还混了甩身体、走路之类，起止要调、要拆成几段——是排期问题不是判断问题，有空回来弄">
                        <Tag color="magenta">要细切 {t.uncertain_needs_split}</Tag>
                      </Tooltip>
                    )}
                  </Space>
                );
              },
            },
            {
              title: "疑似片段",
              key: "cands",
              // 三种待定拆开写之后标签变多了，给宽一点，不然常年折成两行
              width: 250,
              // 挑下一段来看时，先看"还剩几条没确认"最多的那几段——排完序直接从
              // 上往下做。并列的按总数排，候选多的那段值得先看
              sorter: (a, b) =>
                a.cand_pending - b.cand_pending ||
                a.cand_pending + a.cand_confirmed + a.cand_relabeled + a.cand_rejected + a.cand_uncertain -
                  (b.cand_pending + b.cand_confirmed + b.cand_relabeled + b.cand_rejected + b.cand_uncertain),
              // 正式片段之外模型可能漏掉的那些。这里主要看"还剩几条没看"，
              // 以及看完的结论：补成抓挠 / 改成别的类别（人纠正过的误报）/ 排除
              render: (_: unknown, t) => {
                const total =
                  t.cand_pending + t.cand_confirmed + t.cand_relabeled + t.cand_rejected + t.cand_uncertain;
                if (!total) return <Typography.Text type="secondary">无</Typography.Text>;
                return (
                  <Space size={4} wrap>
                    {t.cand_pending > 0 && <Tag color="gold">待确认 {t.cand_pending}</Tag>}
                    {t.cand_confirmed > 0 && (
                      <Tooltip title="看完确认确实是抓挠，已补成正式片段（模型漏检）">
                        <Tag color="green">补抓挠 {t.cand_confirmed}</Tag>
                      </Tooltip>
                    )}
                    {t.cand_relabeled > 0 && (
                      <Tooltip title="其实是别的动作（多半是甩身体），已按那个类别记下——既是那类的正例，也是抓挠的难负样本">
                        <Tag color="blue">改类别 {t.cand_relabeled}</Tag>
                      </Tooltip>
                    )}
                    {/* 待定要写明是哪一种：没画面的可以直接跳过不用再看，看不清的
                        值得换个人再看，要细切的是已经定了性、只差排期 */}
                    {t.cand_uncertain_no_view > 0 && (
                      <Tooltip title="画面里没拍到狗，无从判断；除非补拍否则永远定不了，可以直接跳过">
                        <Tag color="purple">待定·没画面 {t.cand_uncertain_no_view}</Tag>
                      </Tooltip>
                    )}
                    {t.cand_uncertain_ambiguous > 0 && (
                      <Tooltip title="拍到了但像抓挠又不太像；换个人/换个视角也许还能定，值得再看一遍">
                        <Tag color="purple">待定·看不清 {t.cand_uncertain_ambiguous}</Tag>
                      </Tooltip>
                    )}
                    {t.cand_uncertain_needs_split > 0 && (
                      <Tooltip title="确实是抓挠，只是起止要调、要拆细；是排期问题不是判断问题">
                        <Tag color="magenta">待定·要细切 {t.cand_uncertain_needs_split}</Tag>
                      </Tooltip>
                    )}
                    {t.cand_rejected > 0 && <Tag>排除 {t.cand_rejected}</Tag>}
                  </Space>
                );
              },
            },
            {
              title: "操作",
              key: "op",
              width: 90,
              // 这里只负责挑一段进去看：没看过视频就下结论没有意义，所以确认/通过
              // 都放在工作台底部，看完当场点
              render: (_: unknown, t) => (
                <Button size="small" type="link" loading={wsLoading === t.task_id} onClick={() => openWorkspace(t.task_id)}>
                  查看标注
                </Button>
              ),
            },
          ]))}
        />
      </Modal>
      <Modal
        title={`${photoFor?.date ?? ""} ${photoFor?.dog_name ?? ""} 的皮肤照片（${photoFor?.photo_count ?? 0} 张）`}
        open={photoFor != null}
        // 在弹窗里评过级，关掉时把跟踪表刷一下，「照片评级」那一列跟着变
        onCancel={() => { setPhotoFor(null); trackQc.invalidateQueries({ queryKey: ["skin-tracking"] }); }}
        footer={null}
        // 评级标准在右边打开时，照片弹窗让到左边，一边看标准一边评
        width={standardInset ? `calc(100vw - ${standardInset}px - 32px)` : 1100}
        style={standardInset ? { margin: "0 0 0 16px", top: 20, maxWidth: "none" } : undefined}
      >
        {photoFor && (
          <PhotoGallery
            album="skin"
            rating
            hint="点图放大，可左右翻；看完在狗名那一栏右边点一档评级"
            filterDate={photoFor.date}
            filterDog={photoFor.photo_dog ?? photoFor.dog_name}
          />
        )}
      </Modal>
    </div>
  );
}

// ── 项目联动：标注平台 AI 版 / 人工版抓挠统计 ──────────────────────────

// 筛选条件记在浏览器本地；结果本身存在后端 skin_daily_stats 表里，打开页面直接读库
const LINK_FILTER_KEY = "skin-link-filter";
type LinkFilter = { from: string; to: string; projectId: number | null; includeDrafts: boolean; dogs?: string[]; sites?: string[]; rooms?: string[]; breeds?: string[] };
const loadLinkFilter = (): LinkFilter => {
  try {
    const raw = localStorage.getItem(LINK_FILTER_KEY);
    if (raw) return JSON.parse(raw) as LinkFilter;
  } catch { /* 存不了就用默认值 */ }
  return {
    from: dayjs().subtract(13, "day").format("YYYY-MM-DD"),
    to: dayjs().format("YYYY-MM-DD"),
    projectId: null,
    includeDrafts: false,
  };
};

// 「重新拉取」在服务器后台跑（见后端 services/skin_link_job.py）：点一下只是开始，
// 页面每两秒问一次进度——刷新页面、换电脑打开都能接着看到，也不会一直占着一个请求等到超时。
// 进度是后端按上一次的实测速度估的；开始时间、谁点的、算完没有是真的。
function LinkTab(p: {
  opts: SkinOptions;
  onApply: (c: CInputs, meta: { fill_date: string | null; dog_name: string | null; imu: string; source: CSource; ai: { total: number | null; tier: string | null } | null; human: { total: number | null; tier: string | null } | null }) => void;
}) {
  const qcLink = useQueryClient();
  const [f, setF] = useState<LinkFilter>(loadLinkFilter);
  const setFilter = (patch: Partial<LinkFilter>) =>
    setF((prev) => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(LINK_FILTER_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  const range: [dayjs.Dayjs, dayjs.Dayjs] = [dayjs(f.from), dayjs(f.to)];
  const { data: projects } = useQuery({ queryKey: ["projects"], queryFn: listProjects });

  // 打开就读库里存好的结果，不扫 NAS、不调 AI 服务
  const { data, isFetching } = useQuery({
    queryKey: ["skin-link", f.from, f.to],
    queryFn: () => skinLinkStats({ date_from: f.from, date_to: f.to }),
    refetchOnWindowFocus: false,
  });
  // 后台那一趟的状态：打开页面就查一次，在算就每 2 秒再查
  const { data: job, refetch: refetchJob } = useQuery({
    queryKey: ["skin-link-refresh"],
    queryFn: skinLinkRefreshStatus,
    refetchInterval: (q) => (q.state.data?.status === "running" ? 2000 : false),
    refetchOnWindowFocus: true,
  });
  const recomputing = job?.status === "running";
  // 秒数自己走（200ms 一跳），不用等下一次轮询
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!recomputing) return;
    const t = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(t);
  }, [recomputing]);
  const elapsedMs = recomputing && job?.started_at ? Math.max(0, now - job.started_at * 1000) : 0;
  const estimateMs = (job?.estimate_sec ?? 0) * 1000;
  // 哪些天的标注在上次算完之后改过。不自动重算：改一天会牵动别的天（基线是这只狗
  // 所有算过的天的中位数），而且一次全量是几百次 algo 调用——标注是高频操作，
  // 自动触发等于每存一次草稿就打一轮后端。提醒到位，按钮还是人按。
  const { data: stale, refetch: refetchStale } = useQuery({
    queryKey: ["skin-link-staleness"],
    queryFn: skinLinkStaleness,
    refetchOnWindowFocus: false,
  });
  const allRows = data?.rows ?? [];
  // 只看某几只狗：纯前端筛，不用重新拉取
  const metaRows = allRows.filter((r) => matchDogMeta(r, f));
  const rows = f.dogs?.length ? metaRows.filter((r) => r.dog_name && f.dogs!.includes(r.dog_name)) : metaRows;
  const warnings = data?.warnings ?? [];
  const loading = isFetching || recomputing;

  // 重新拉取 = 扫一遍 NAS / 任务重算，覆盖库里的结果；标注有更新时才需要点
  const pull = async (over?: { from: string; to: string }) => {
    const from = over?.from ?? f.from;
    const to = over?.to ?? f.to;
    // 换了范围就把筛选也跟着挪过去，不然算完的行跟界面上显示的范围对不上
    if (over) setFilter({ from, to });
    const st = await skinLinkRefreshStart({
      date_from: from, date_to: to, project_id: f.projectId, include_drafts: f.includeDrafts,
    });
    if (st.status === "running" && (st.date_from !== from || st.date_to !== to)) {
      message.info(`${st.by} 正在算 ${st.date_from} ~ ${st.date_to}，等它算完再点`);
    }
    refetchJob();
  };
  // 从「在算」变成「算完 / 出错」：刷新表格、提示一次（只在这个页面上看着它算完时提示）
  const lastStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    const prev = lastStatus.current;
    lastStatus.current = job?.status;
    if (prev !== "running" || !job || job.status === "running") return;
    if (job.status === "done") {
      qcLink.invalidateQueries({ queryKey: ["skin-link"] });
      refetchStale();
      if (!job.rows) message.info(job.warnings?.[0] ?? "这段日期里没有样本/任务");
      else message.success(`已重新计算并保存 ${job.rows} 行`);
    } else if (job.status === "error") {
      message.error(`重新拉取失败：${job.error}`, 8);
    }
  }, [job, qcLink, refetchStale]);
  const apply = (row: LinkRow, source: "ai" | "human") => {
    const side = source === "ai" ? row.ai : row.human;
    if (!side) return;
    const { fill_date, dog_name, warnings: w, ...cin } = side.c_inputs;
    w.forEach((x) => message.warning(x, 6));
    p.onApply(cin, {
      fill_date: fill_date ?? row.date, dog_name: dog_name ?? p.opts.imu_dog_default_map[row.imu] ?? null, imu: row.imu, source,
      ai: row.ai ? { total: row.ai.c.total, tier: row.ai.c.tier } : null,
      human: row.human ? { total: row.human.c.total, tier: row.human.c.tier } : null,
    });
    message.success(`已把 ${row.date} ${row.imu} 的${source === "ai" ? "AI 版" : "人工版"}统计填进「C值计算」`);
  };
  const side = (s: LinkRow["ai"]) => s ? (
    <span>
      {s.stats.event_count} 次 / {fmt(s.stats.total_duration_min, 1)} 分 → <b>{s.c.total ?? "—"}</b> <Tag color={tierColor(s.c.tier)}>{s.c.tier}</Tag>
      {s.stats.data_quality_flag !== "good" && <Tag color="orange">佩戴 {fmt(s.stats.valid_wear_hours, 1)}h</Tag>}
    </span>
  ) : <Typography.Text type="secondary">—</Typography.Text>;

  return (
    <div>
      <Space wrap style={{ marginBottom: 8 }}>
        <DatePicker.RangePicker
          value={range}
          onChange={(v) => v && v[0] && v[1] && setFilter({ from: v[0].format("YYYY-MM-DD"), to: v[1].format("YYYY-MM-DD") })}
          allowClear={false}
        />
        <Select allowClear placeholder="全部项目" style={{ width: 220 }} value={f.projectId ?? undefined} onChange={(v) => setFilter({ projectId: v ?? null })}
          options={(projects ?? []).map((pr) => ({ value: pr.id, label: pr.name }))} />
        <Select mode="multiple" allowClear showSearch placeholder="全部狗" style={{ width: 200 }} maxTagCount="responsive"
          value={f.dogs ?? []} onChange={(v) => setFilter({ dogs: v })}
          options={dogOptions(metaRows)} />
        <DogMetaFilter rows={allRows} value={f} onChange={setFilter} />
        <Checkbox checked={f.includeDrafts} onChange={(e) => setFilter({ includeDrafts: e.target.checked })}>
          人工版包含未审核的草稿
        </Checkbox>
        <Button type="primary" loading={loading} onClick={() => pull()}>重新拉取</Button>
        {recomputing && (() => {
          const over = estimateMs > 0 && elapsedMs > estimateMs;
          // 到不了 100%：真算完了这块整个就没了，停在 99% 比停在 100% 干等要诚实
          const pct = estimateMs > 0 ? Math.min(99, Math.round((elapsedMs / estimateMs) * 100)) : 0;
          const sec = (ms: number) => `${Math.round(ms / 1000)} 秒`;
          return (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 320 }}>
              <Progress
                percent={pct}
                size="small"
                status={over ? "normal" : "active"}
                style={{ width: 160, marginBottom: 0 }}
              />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {job?.by} 在算 {job?.date_from} ~ {job?.date_to}，已用 {sec(elapsedMs)}
                {over
                  ? <>，比预估（{sec(estimateMs)}）久了，还在算…</>
                  : <>，预计还要 {sec(Math.max(0, estimateMs - elapsedMs))}</>}
              </Typography.Text>
              <Tooltip title="这一趟是一次整体计算：C 值的基线要用库里所有天的中位数，没法切成几段边算边报进度。所以进度是按上一次的实测速度估的——计时是真的，估算会越用越准。在服务器后台算，刷新页面、关掉再开都不影响，回来还能看到进度。">
                <QuestionCircleOutlined style={{ color: "#999" }} />
              </Tooltip>
            </span>
          );
        })()}
        {data && !loading && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            共 {rows.length}{rows.length !== allRows.length ? ` / ${allRows.length}` : ""} 行{data.from_cache ? "（存在服务器上，打开就有）" : "（刚算完并已保存）"}
            {/* 过几天再看这张表，得知道它是不是还反映当前的标注 */}
            {data.computed_at && <>，数据算于 <b>{data.computed_at}</b></>}；
            标注有更新、或者改了上面的条件，再点「重新拉取」
          </Typography.Text>
        )}
      </Space>
      {/* 「源没了」跟「改过了」是两回事，处理办法相反：前者重算救不回来（没有数据源
          可算），只能去「每日跟踪表 → 清理历史结果」删掉；后者才是重算。混在一条
          提示里，人照着点「全部重新算」会发现数字纹丝不动，然后以为功能坏了。 */}
      {stale && stale.orphan_days.length > 0 && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message={`有 ${stale.orphan_days.length} 天的项目已经被删了，但跟踪表上还留着这些天的数字：${stale.orphan_days.slice(0, 8).join("、")}${stale.orphan_days.length > 8 ? ` 等 ${stale.orphan_days.length} 天` : ""}`}
          description={
            <>
              这些天已经没有任何任务了，<b>重算也救不回来</b>——没有数据源可算，
              重算只会把它们原样留着。
              去「每日跟踪表」右上角的<b>「清理历史结果」</b>，勾「只清已经没有任务的天」删掉。
              <br />
              删完记得回这里点一次「全部重新算」：基线是这只狗「所有算过的天」的中位数，
              少了几天，剩下那些天的 C 值会跟着变。
            </>
          }
        />
      )}
      {stale && stale.stale_days.length > 0 && stale.range && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={`有 ${stale.stale_days.length} 天的标注在上次计算之后改过：${stale.stale_days.slice(0, 8).join("、")}${stale.stale_days.length > 8 ? ` 等 ${stale.stale_days.length} 天` : ""}`}
          description={
            <>
              这里的数字是点「重新拉取」时算下来存着的，标注改了不会自动跟着变。
              {/* 只重算变过的那几天会让新旧基线混在一起：基线是这只狗所有算过的天的
                  中位数，一半用新数据一半用旧的，算出来的 C 值哪一版都不是。
                  所以按钮走全量，范围自动铺到算过的第一天到最后一天。 */}
              重算走全量（{stale.range.from} ~ {stale.range.to}，共 {stale.computed_days} 天）——
              基线是「所有算过的天」的中位数，只补几天会让新旧基线混在一起，C 值哪一版都不是。
            </>
          }
          action={
            <Button size="small" type="primary" loading={loading}
                    onClick={() => stale.range && pull(stale.range)}>
              全部重新算
            </Button>
          }
        />
      )}
      {/* 这段说明原来常驻占三行。它是"第一次用要读一遍、之后再也不看"的东西，
          而下面那张表才是天天在看的。收进问号里，需要时点开。 */}
      <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
        AI 版 vs 人工版，按 (日期, IMU) 对比。 <TabsHelp />
      </Typography.Paragraph>
      {warnings.length > 0 && (
        // 拉不到数或者数字看着不对时，原因基本都在这里（AI 服务没起、样本缺时间戳……）
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 8 }}
          message={`有 ${warnings.length} 条提示`}
          description={
            <div style={{ maxHeight: 120, overflow: "auto", fontSize: 12 }}>
              {warnings.slice(0, 20).map((w, i) => (
                <div key={i}>{w}</div>
              ))}
              {warnings.length > 20 && <div>…还有 {warnings.length - 20} 条</div>}
            </div>
          }
        />
      )}
      <Table size="small" rowKey={(r) => `${r.date}-${r.imu}`} dataSource={rows} pagination={false} scroll={{ x: "max-content" }}
        columns={[
          // 默认按日期倒序：几百行的时候最想先看最近几天。日期是 YYYY-MM-DD，
          // 字符串比较就等于时间比较，不用先 parse 成日期
          {
            title: "日期",
            dataIndex: "date",
            defaultSortOrder: "descend" as const,
            sorter: (a: LinkRow, b: LinkRow) => a.date.localeCompare(b.date) || a.imu.localeCompare(b.imu),
            sortDirections: ["descend", "ascend"] as const,
          },
          { title: "机位 / 狗", render: (_, r: LinkRow) => (
            <div>
              {`${r.imu} / ${r.dog_name ?? p.opts.imu_dog_default_map[r.imu] ?? "?"}`}
              {dogMetaText(r) && <div style={{ fontSize: 11, color: "#888", whiteSpace: "nowrap" }}>{dogMetaText(r)}</div>}
            </div>
          ) },
          { title: "任务进度", render: (_, r: LinkRow) => (
            <Space size={4}>
              <span>{r.tasks.approved}/{r.tasks.total} 已通过</span>
              {r.tasks.submitted > 0 && <Tag color="blue">待审 {r.tasks.submitted}</Tag>}
              {r.tasks.no_ai > 0 && <Tag>无 AI {r.tasks.no_ai}</Tag>}
              <Tag color={r.human_status === "complete" ? "green" : r.human_status === "partial" ? "orange" : undefined}>
                {r.human_status === "complete" ? "人工完整" : r.human_status === "partial" ? "人工部分" : "无人工"}
              </Tag>
              {r.ai_mode.includes("raw") && <Tag color="volcano">AI 调试版</Tag>}
            </Space>
          ) },
          { title: "AI 版：次数 / 时长 → C", render: (_, r: LinkRow) => side(r.ai) },
          { title: "人工版：次数 / 时长 → C", render: (_, r: LinkRow) => side(r.human) },
          { title: "ΔC", render: (_, r: LinkRow) => {
            if (r.ai?.c.total == null || r.human?.c.total == null) return "—";
            const d = r.human.c.total - r.ai.c.total;
            return <span style={{ color: Math.abs(d) >= 10 ? "#ff4d4f" : undefined }}>{d > 0 ? "+" : ""}{d.toFixed(1)}</span>;
          } },
          { title: "操作", render: (_, r: LinkRow) => (
            <Space>
              <Button size="small" disabled={!r.ai} onClick={() => apply(r, "ai")}>用 AI 版</Button>
              <Button size="small" type="primary" disabled={!r.human} onClick={() => apply(r, "human")}>用人工版</Button>
            </Space>
          ) },
        ]} />
    </div>
  );
}

function StatsTab(p: { opts: SkinOptions; onApply: (c: CInputs, meta: { fill_date: string | null; dog_name: string | null; imu: string }) => void }) {
  const [roots, setRoots] = useState(p.opts.default_stats_roots);
  const [rows, setRows] = useState<StatsRow[]>([]);
  const [status, setStatus] = useState("");
  const [dateLabel, setDateLabel] = useState<string | null>(null);
  const [imu, setImu] = useState<string | null>(null);
  const [dog, setDog] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const dates = useMemo(() => [...new Set(rows.map((r) => r.date_label))].sort(), [rows]);
  const imus = useMemo(() => [...new Set(rows.filter((r) => r.date_label === dateLabel).map((r) => r.imu))].sort(), [rows, dateLabel]);
  const match = rows.find((r) => r.date_label === dateLabel && r.imu === imu);

  const scan = async () => {
    setScanning(true);
    try {
      const r = await skinStatsScan(roots);
      setRows(r.rows); setStatus(r.message);
      if (r.rows.length) { const last = r.date_labels![r.date_labels!.length - 1]; setDateLabel(last); }
    } finally { setScanning(false); }
  };
  useEffect(() => { if (imus.length) { setImu(imus[0]); } }, [imus]);
  useEffect(() => { if (imu) setDog(p.opts.imu_dog_default_map[imu] ?? null); }, [imu, p.opts]);

  const apply = async () => {
    if (!match) return;
    const c = await skinStatsToC(match);
    const { fill_date, dog_name, warnings, ...cin } = c;
    warnings.forEach((w) => message.warning(w, 6));
    p.onApply(cin, { fill_date, dog_name: dog ?? dog_name, imu: match.imu });
    message.success(`已把 ${match.date} ${match.imu} 的统计数据填进「C值计算」`);
  };

  return (
    <div>
      <Space.Compact style={{ width: "100%", maxWidth: 800 }}>
        <Input value={roots} onChange={(e) => setRoots(e.target.value)} placeholder="推理结果根目录（逗号分隔，相对 imu_train 仓库或绝对路径）" />
        <Button type="primary" loading={scanning} onClick={scan}>扫描</Button>
      </Space.Compact>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 4 }}>
        扫 {"{root}/{day}/抓挠/imu_daily_scratch_stats.csv"}（run_review_bins_all_days.sh 加 IMU_STATS=1 的产出）。{status}
      </Typography.Paragraph>
      <Space wrap style={{ marginBottom: 12 }}>
        <Select placeholder="日期" style={{ width: 260 }} value={dateLabel ?? undefined} onChange={setDateLabel} options={dates.map((d) => ({ value: d, label: d }))} />
        <Select placeholder="机位（IMU）" style={{ width: 140 }} value={imu ?? undefined} onChange={setImu} options={imus.map((i) => ({ value: i, label: i }))} />
        <Select placeholder="对应狗狗" style={{ width: 180 }} value={dog ?? undefined} onChange={setDog} allowClear options={p.opts.dog_names.map((d) => ({ value: d, label: d }))} />
        <Button type="primary" disabled={!match} onClick={apply}>应用到「C值计算」</Button>
      </Space>
      {match && (
        <Descriptions column={2} size="small" bordered style={{ maxWidth: 900 }}>
          <Descriptions.Item label="佩戴时长">{fmt(match.valid_wear_hours, 1)} 小时（{match.data_quality_flag}）</Descriptions.Item>
          <Descriptions.Item label="今日次数 / 时长">{match.event_count} 次 / {fmt(match.total_duration_min, 1)} 分钟</Descriptions.Item>
          <Descriptions.Item label="最长单次抓挠">{fmt(match.max_event_duration_sec, 0)} 秒</Descriptions.Item>
          <Descriptions.Item label="聚集时段数">{match.cluster_count}</Descriptions.Item>
          <Descriptions.Item label="夜间事件数">{match.night_event_count}</Descriptions.Item>
          <Descriptions.Item label="ZN / ZD">{match.zn} / {match.zd}</Descriptions.Item>
          <Descriptions.Item label="长时间抓挠">{match.long_scratch ? "是" : "否"}</Descriptions.Item>
          <Descriptions.Item label="持续天数（自动估算）">{match.persistence_days}</Descriptions.Item>
          <Descriptions.Item label="基线次数 / 时长（自动估算）" span={2}>
            {match.has_baseline ? `${match.baseline_count} 次 / ${fmt(match.baseline_duration_min, 1)} 分钟（${match.n_baseline_days} 天历史）` : "— 还没有基线（变化幅度不计分，C 值上限 70）"}
          </Descriptions.Item>
        </Descriptions>
      )}
      {match && match.data_quality_flag !== "good" && <Alert style={{ marginTop: 8, maxWidth: 900 }} type="warning" showIcon message="这天佩戴时长不足 12 小时（数据不完整），抓挠次数天然偏低，不建议直接拿这天定 C 档位" />}
    </div>
  );
}

// ── C 值计算 ──────────────────────────────────────────────────────────

function CTab(p: {
  cIn: CInputs; setCIn: (c: CInputs) => void; cRes: CResult | null; cSource: CSource;
  cCompare: { ai: { total: number | null; tier: string | null } | null; human: { total: number | null; tier: string | null } | null }; goto: (k: string) => void;
}) {
  const { cIn, setCIn, cRes } = p;
  const num = (k: keyof CInputs, label: string, info?: string) => (
    <div>
      <Typography.Text>{label}</Typography.Text>
      {info && <Typography.Text type="secondary" style={{ fontSize: 12, display: "block" }}>{info}</Typography.Text>}
      <InputNumber min={0} value={cIn[k] as number} onChange={(v) => setCIn({ ...cIn, [k]: v ?? 0 })} style={{ width: 160 }} />
    </div>
  );
  const comp = cRes?.components;
  return (
    <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
      <div style={{ flex: 1, minWidth: 420 }}>
        <Checkbox checked={cIn.has_baseline} onChange={(e) => setCIn({ ...cIn, has_baseline: e.target.checked })} style={{ marginBottom: 12 }}>
          已经有个人基线（没有的话「变化幅度」不计分，C 值上限 70）
        </Checkbox>
        <Space wrap size={16} style={{ marginBottom: 12 }}>
          {num("baseline_count", "基线抓挠次数")}{num("baseline_duration_min", "基线抓挠时长（分钟）")}
          {num("today_count", "今日抓挠次数")}{num("today_duration_min", "今日抓挠时长（分钟）")}
        </Space>
        <Space wrap size={16} style={{ marginBottom: 12 }}>
          {num("cluster_count", "聚集时段数", "1 小时内抓挠事件 ≥5 次记为 1 个")}
          {num("persistence_days", "持续天数", "过去 7 天变化幅度分连续 ≥10 分的天数")}
          {num("zn", "ZN：普通抓挠次数", "没打断睡眠的")}
          {num("zd", "ZD：打断睡眠的抓挠次数", "夜间 22:00-06:00，相邻 <5 分钟合并")}
        </Space>
        <Checkbox checked={cIn.long_scratch} onChange={(e) => setCIn({ ...cIn, long_scratch: e.target.checked })}>今日出现长时间抓挠（连续/高聚集达 60 秒）</Checkbox>
        <div style={{ marginTop: 12 }}>
          <Space><Button onClick={() => p.goto("q")}>去「填写问答」填问卷</Button><Button onClick={() => p.goto("s")}>跳过问答，直接看「S总分」</Button></Space>
        </div>
      </div>
      <div style={{ width: 380 }}>
        <Descriptions title={<span>C 值：<b style={{ fontSize: 20 }}>{cRes?.total ?? "—"}</b> <Tag color={tierColor(cRes?.tier)}>{cRes?.tier}</Tag>
            <Tag>{SOURCE_LABEL[p.cSource]}</Tag>
            {p.cCompare.ai && <Tag color="purple">AI 版 {p.cCompare.ai.total ?? "—"} {p.cCompare.ai.tier}</Tag>}
            {p.cCompare.human && <Tag color="green">人工版 {p.cCompare.human.total ?? "—"} {p.cCompare.human.tier}</Tag>}
          </span>} column={1} size="small" bordered>
          <Descriptions.Item label="变化幅度 (0-30)">{comp ? (comp.delta.counted ? `${comp.delta.score}${comp.delta.by ? `（按${comp.delta.by}，比值 ${comp.delta.ratio?.toFixed(2)}）` : ""}` : "不计分（无基线）") : "—"}</Descriptions.Item>
          <Descriptions.Item label="聚集程度 (0-20)">{comp?.cluster.score ?? "—"}</Descriptions.Item>
          <Descriptions.Item label="持续程度 (0-20)">{comp?.persistence.score ?? "—"}</Descriptions.Item>
          <Descriptions.Item label="中断影响 (0-30)">{comp?.interruption.score ?? "—"}</Descriptions.Item>
        </Descriptions>
        {!!cRes?.red_flags.length && <Alert style={{ marginTop: 8 }} type="error" showIcon message={`🚩 红旗：${cRes.red_flags.join("、")} → 直接判 C2`} />}
      </div>
    </div>
  );
}

// ── S 总分 ────────────────────────────────────────────────────────────

function STab(p: { sRes: SResult | null; sCValue: number | null; setSCValue: (v: number | null) => void; answers: Answers; qScore: QScore | null; goto: (k: string) => void }) {
  const r = p.sRes;
  return (
    <div style={{ maxWidth: 700 }}>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Text>C 值（0-100，留空按 0 算；从「C值计算」页会自动带过来）</Typography.Text>
        <InputNumber min={0} max={100} value={p.sCValue} onChange={p.setSCValue} />
      </Space>
      <Descriptions title={<span>S 总分：<b style={{ fontSize: 20 }}>{r?.total ?? "—"}</b> <Tag color={tierColor(r?.c_tier)}>{r?.c_tier || "C?"}</Tag><Tag color={tierColor(r?.s_tier)}>{r?.s_tier}</Tag></span>} column={1} size="small" bordered>
        <Descriptions.Item label="C 值 ×40%">{r ? `${r.c_missing ? "⚠️ 还没填 C 值，按 0 算" : r.c_value_used} → ${r.c_score.toFixed(2)}` : "—"}</Descriptions.Item>
        <Descriptions.Item label="皮肤状态组 ×35%">{r ? `${r.skin_group_raw} → ${r.skin_group_score.toFixed(2)}` : "—"}</Descriptions.Item>
        <Descriptions.Item label="毛发状态组 ×25%">{r ? `${r.hair_group_raw} → ${r.hair_group_score.toFixed(2)}` : "—"}</Descriptions.Item>
      </Descriptions>
      {!!r?.red_flags.length && <Alert style={{ marginTop: 8 }} type="error" showIcon message={`🚩 红旗：${r.red_flags.join("、")} → 直接判 S2`} />}
      {!!p.qScore?.missing.length && <Alert style={{ marginTop: 8 }} type="info" showIcon message={`问答还有没填的：${p.qScore.missing.join("、")}`} action={<Button size="small" onClick={() => p.goto("q")}>去填</Button>} />}
    </div>
  );
}

// ── ML 版对比 ─────────────────────────────────────────────────────────

function MlTab(p: { opts: SkinOptions; answers: Answers; dogName: string | null; onGotoQ: (date: string, dog: string | null) => void }) {
  const [roots, setRoots] = useState(p.opts.default_stats_roots);
  const [rows, setRows] = useState<MlRow[]>([]);
  const [status, setStatus] = useState("");
  const [dateLabel, setDateLabel] = useState<string | null>(null);
  const [imu, setImu] = useState<string | null>(null);
  const [dog, setDog] = useState<string | null>(p.dogName);
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null);
  const [cRes, setCRes] = useState<MlPredict | null>(null);
  const [sRes, setSRes] = useState<MlPredict | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const dates = useMemo(() => [...new Set(rows.map((r) => r.date_label))].sort(), [rows]);
  const imus = useMemo(() => [...new Set(rows.filter((r) => r.date_label === dateLabel).map((r) => r.imu))].sort(), [rows, dateLabel]);
  const match = rows.find((r) => r.date_label === dateLabel && r.imu === imu);
  useEffect(() => { if (imus.length) setImu(imus[0]); }, [imus]);
  useEffect(() => { if (imu) setDog(p.opts.imu_dog_default_map[imu] ?? null); }, [imu, p.opts]);

  const sel = match ? { rows, date_label: match.date_label, imu: match.imu, dog_name: dog } : null;
  const answered = ["has_hair_loss", "color", "odor", "lesion", "coat", ...(p.answers.has_hair_loss === "是" ? ["hair_spot", "hair_diameter"] : [])].filter((k) => p.answers[k as keyof Answers]).length;
  const total = p.answers.has_hair_loss === "是" ? 7 : 5;

  const run = async (what: "preview" | "c" | "s") => {
    if (!sel) { message.warning("请先扫描并选好日期、机位"); return; }
    setBusy(what);
    try {
      if (what === "preview") { const r = await skinMlPreview(sel); setPreview(r.ok ? (r.empty ? { 提示: r.message } : r.features ?? null) : { 错误: r.message }); }
      else if (what === "c") setCRes(await skinMlPredictC(sel));
      else setSRes(await skinMlPredictS({ ...sel, answers: p.answers }));
    } finally { setBusy(null); }
  };
  const probaTable = (r: MlPredict) => (
    <Table size="small" pagination={false} rowKey="k" dataSource={Object.entries(r.proba ?? {}).map(([k, v]) => ({ k, v }))}
      columns={[{ title: "档位", dataIndex: "k", render: (k: string) => (k === r.tier ? <b>{k}</b> : k) }, { title: "模型概率", dataIndex: "v", render: (v: number, row) => (row.k === r.tier ? <b>{(v * 100).toFixed(1)}%</b> : `${(v * 100).toFixed(1)}%`) }]} />
  );
  const featureLabels: Record<string, string> = { valid_wear_hours: "佩戴时长(小时)", data_quality_flag: "数据质量", event_count: "今日次数", total_duration_min: "今日时长(分钟)", max_event_duration_sec: "最长单次(秒)", cluster_count: "聚集时段数", night_ratio: "夜间占比", sleep_disruption_count: "睡眠中断次数", history_days_available: "历史天数", has_any_baseline: "已建立基线", z_score_vs_self: "z分数", consecutive_days_above_baseline: "连续偏高天数" };

  return (
    <div>
      <Alert type="info" showIcon style={{ marginBottom: 12, maxWidth: 1000 }}
        message="这一页是老的逐天调试工具：直接扫 NAS 上的 AI 结果目录、一天一天点。每只狗每天的结果看「ML 结果」，造数据看模型怎么判看「模拟」，重训看「模型与训练」" />
      <Space.Compact style={{ width: "100%", maxWidth: 800 }}>
        <Input value={roots} onChange={(e) => setRoots(e.target.value)} />
        <Button type="primary" loading={busy === "scan"} onClick={async () => { setBusy("scan"); try { const r = await skinMlScan(roots); setRows(r.rows); setStatus(r.message); if (r.rows.length) setDateLabel(r.date_labels![r.date_labels!.length - 1]); } finally { setBusy(null); } }}>扫描</Button>
      </Space.Compact>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 4 }}>扫 {"{root}/{day}/_infer 或 {day}/抓挠/_infer 下的 *_infer.json"}（只看目录名，不读内容）。{status}</Typography.Paragraph>
      <Space wrap style={{ marginBottom: 12 }}>
        <Select placeholder="日期" style={{ width: 260 }} value={dateLabel ?? undefined} onChange={setDateLabel} options={dates.map((d) => ({ value: d, label: d }))} />
        <Select placeholder="机位" style={{ width: 140 }} value={imu ?? undefined} onChange={setImu} options={imus.map((i) => ({ value: i, label: i }))} />
        <Select placeholder="对应狗狗（决定品种）" style={{ width: 200 }} value={dog ?? undefined} onChange={setDog} allowClear options={p.opts.dog_names.map((d) => ({ value: d, label: d }))} />
        <Button disabled={!sel} loading={busy === "preview"} onClick={() => run("preview")}>① 查看这天的统计数据</Button>
      </Space>
      {preview && <Descriptions column={3} size="small" bordered style={{ maxWidth: 1000, marginBottom: 12 }}>{Object.entries(preview).map(([k, v]) => <Descriptions.Item key={k} label={featureLabels[k] ?? k}>{typeof v === "number" ? (Number.isInteger(v) ? v : v.toFixed(2)) : String(v ?? "—")}</Descriptions.Item>)}</Descriptions>}
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
        <div style={{ width: 360 }}>
          <Button type="primary" block disabled={!sel} loading={busy === "c"} onClick={() => run("c")}>② 预测 C 档位（模型 A）</Button>
          {cRes && (cRes.ok ? <div style={{ marginTop: 8 }}><Tag color={tierColor(cRes.tier)} style={{ fontSize: 16, padding: "4px 12px" }}>{cRes.tier}</Tag>{probaTable(cRes)}</div> : <Alert style={{ marginTop: 8 }} type="warning" message={cRes.message} />)}
        </div>
        <div style={{ width: 360 }}>
          <Space direction="vertical" style={{ width: "100%" }}>
            <Button block onClick={() => match && p.onGotoQ(match.date, dog)}>去「填写问答」填问卷（可选）</Button>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{answered ? `✅ 问答已填 ${answered}/${total} 题，预测 S 时会带上` : "⚠️ 还没填问答——模型 B 会只用 IMU 特征预测"}</Typography.Text>
            <Button type="primary" block disabled={!sel} loading={busy === "s"} onClick={() => run("s")}>③ 预测 S 档位（模型 B）</Button>
          </Space>
          {sRes && (sRes.ok ? (
            <div style={{ marginTop: 8 }}>
              <Tag color={tierColor(sRes.tier)} style={{ fontSize: 16, padding: "4px 12px" }}>{sRes.tier}</Tag>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>{sRes.used_questionnaire ? "（用了问答答案）" : "（没有问答，只用 IMU 特征）"}{sRes.c_tier_from_a ? `，模型 A：${sRes.c_tier_from_a}` : ""}</Typography.Text>
              {probaTable(sRes)}
              {!!sRes.missing_features?.length && <Typography.Text type="secondary" style={{ fontSize: 12 }}>另有 {sRes.missing_features.length} 个特征因历史不够/没填问答暂缺（模型原生支持缺失值）</Typography.Text>}
            </div>
          ) : <Alert style={{ marginTop: 8 }} type="warning" message={sRes.message} />)}
        </div>
      </div>
      <Alert style={{ marginTop: 12, maxWidth: 800 }} type="info" showIcon message={p.opts.ml_caveat} />
    </div>
  );
}

// ── 周报表 ────────────────────────────────────────────────────────────

function WeeklyTab(p: { opts: SkinOptions }) {
  const qc = useQueryClient();
  const cols = p.opts.weekly_report_columns;
  const autofillCols = new Set(p.opts.weekly_autofill_indices.map((i) => cols[i]));
  const [imu, setImu] = useState<string>("IMU1");
  const { data: rows, isLoading } = useQuery({ queryKey: ["skin-weekly", imu], queryFn: () => listWeekly(imu) });
  const refresh = () => qc.invalidateQueries({ queryKey: ["skin-weekly"] });

  // 批量自动填
  const [roots, setRoots] = useState(p.opts.default_stats_roots);
  const [stats, setStats] = useState<StatsRow[]>([]);
  const [statsMsg, setStatsMsg] = useState("");
  const [pickDates, setPickDates] = useState<string[]>([]);
  const [dog, setDog] = useState<string | null>(p.opts.imu_dog_default_map[imu] ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { setDog(p.opts.imu_dog_default_map[imu] ?? null); }, [imu, p.opts]);
  const statsImus = useMemo(() => [...new Set(stats.map((r) => r.imu))].sort(), [stats]);
  const statsDates = useMemo(() => [...new Set(stats.filter((r) => r.imu === imu).map((r) => r.date_label))].sort(), [stats, imu]);

  // 编辑单独一天
  const [editDate, setEditDate] = useState<string | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const loadDay = async (d: string) => {
    const existing = rows?.find((r) => r.report_date === d);
    const base: Record<string, unknown> = existing ? existing.data : Object.fromEntries(cols.map((c) => [c, ""]));
    base[cols[0]] = d;
    const withDefaults = await weeklyDefaults({ imu, report_date: d, data: base });
    setForm(Object.fromEntries(cols.map((c) => [c, String(withDefaults[c] ?? "")])));
  };
  const sections: [string, string[]][] = [
    ["今日佩戴", ["今日佩戴时长", "今日佩戴时间段"]],
    ["模型输出", ["模型-抓挠次数", "模型-抓挠总时长(分钟)", "模型-C级评级", "模型-S级评级", "模型-导出事件记录"]],
    ["人工标注", ["人工-抓挠次数", "人工-抓挠总时长(分钟)", "人工-睡眠打断次数", "人工-导出事件记录"]],
    ["对比（模型vs人工）", ["对比-错误集(模型vs人工)", "对比-误差(模型vs人工)"]],
    ["兽医1", ["兽医1-姓名", "兽医1-抓挠次数", "兽医1-抓挠总时长(分钟)", "兽医1-导出事件记录", "兽医1-睡眠打断次数", "兽医1-C级评级", "兽医1-S评分", "兽医1-状态评估描述", "兽医1-问答分数"]],
    ["兽医2", ["兽医2-姓名", "兽医2-睡眠打断次数", "兽医2-C级评级", "兽医2-S评分", "兽医2-状态评估描述", "兽医2-问答分数"]],
    ["对比（人工vs兽医）", ["对比-错误集(人工vs兽医)", "对比-误差(人工vs兽医)"]],
    ["误差分析（保存时自动算，也可手动改）", ["误差分析-抓挠次数误差(人工vs兽医1)", "误差分析-抓挠时长误差(人工vs兽医1)", "误差分析-C评级误差(兽医1vs兽医2)", "误差分析-S评分误差(兽医1vs兽医2)"]],
    ["素材库", ["素材库地址"]],
  ];

  return (
    <div>
      <Space wrap style={{ marginBottom: 12 }}>
        <Typography.Text>机位/狗：</Typography.Text>
        <Radio.Group optionType="button" buttonStyle="solid" value={imu} onChange={(e) => { setImu(e.target.value); setEditDate(null); setForm({}); }}
          options={Object.keys(p.opts.imu_dog_default_map).map((k) => ({ value: k, label: `${k} ${p.opts.imu_dog_default_map[k]}` }))} />
      </Space>

      <Typography.Title level={5}>批量自动填「模型-」列</Typography.Title>
      <Space.Compact style={{ width: "100%", maxWidth: 800 }}>
        <Input value={roots} onChange={(e) => setRoots(e.target.value)} />
        <Button loading={busy === "scan"} onClick={async () => { setBusy("scan"); try { const r = await skinStatsScan(roots); setStats(r.rows); setStatsMsg(r.message); } finally { setBusy(null); } }}>扫描</Button>
      </Space.Compact>
      <Typography.Text type="secondary" style={{ fontSize: 12, display: "block", margin: "4px 0 8px" }}>{statsMsg}{statsImus.length && !statsImus.includes(imu) ? `（扫描结果里没有 ${imu}，有：${statsImus.join("、")}）` : ""}</Typography.Text>
      <Space wrap style={{ marginBottom: 16 }}>
        <Select mode="multiple" placeholder="选要自动填的日期（可多选）" style={{ minWidth: 360 }} value={pickDates} onChange={setPickDates} options={statsDates.map((d) => ({ value: d, label: d }))} />
        <Button size="small" onClick={() => setPickDates(statsDates)}>全选</Button>
        <Select placeholder="对应狗狗" style={{ width: 180 }} value={dog ?? undefined} onChange={setDog} allowClear options={p.opts.dog_names.map((d) => ({ value: d, label: d }))} />
        <Button type="primary" disabled={!pickDates.length} loading={busy === "fill"} onClick={async () => {
          setBusy("fill");
          try { const r = await weeklyAutofill({ imu, dog_name: dog, stats_rows: stats, date_labels: pickDates }); message.success(`已自动填 ${r.filled} 天${r.skipped.length ? `，跳过：${r.skipped.join("、")}` : ""}`); refresh(); }
          finally { setBusy(null); }
        }}>批量自动填模型列（直接存盘）</Button>
      </Space>

      <Typography.Title level={5}>编辑单独一天</Typography.Title>
      <Space wrap style={{ marginBottom: 8 }}>
        <Select style={{ width: 260 }} placeholder="选已有日期，或输入新日期（2026_8_29）" showSearch allowClear value={editDate ?? undefined}
          onChange={(v) => { setEditDate(v ?? null); if (v) loadDay(v); else setForm({}); }}
          onSearch={(v) => { if (/^\d{4}_\d{1,2}_\d{1,2}$/.test(v)) { setEditDate(v); loadDay(v); } }}
          options={(rows ?? []).map((r) => ({ value: r.report_date, label: r.report_date }))} />
        {editDate && rows?.find((r) => r.report_date === editDate) && (
          <Popconfirm title={`删除 ${imu} ${editDate} 这一天？`} onConfirm={async () => { await deleteWeekly(rows!.find((r) => r.report_date === editDate)!.id); message.success("已删除"); setEditDate(null); setForm({}); refresh(); }}>
            <Button danger>删除这一天</Button>
          </Popconfirm>
        )}
      </Space>
      {editDate && Object.keys(form).length > 0 && (
        <div style={{ marginBottom: 12 }}>
          {sections.map(([title, keys]) => (
            <div key={title} style={{ marginBottom: 8 }}>
              <Typography.Text strong>{title}</Typography.Text>
              <Space wrap style={{ marginTop: 4 }}>
                {keys.map((k) => (
                  <div key={k} style={{ width: 220 }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>{k}{autofillCols.has(k) && "（自动填）"}</Typography.Text>
                    <Input size="small" value={form[k] ?? ""} disabled={autofillCols.has(k)} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
                  </div>
                ))}
              </Space>
            </div>
          ))}
          <Button type="primary" loading={busy === "save"} onClick={async () => {
            setBusy("save");
            try { await upsertWeekly({ imu, report_date: editDate, dog_name: dog, data: form }); message.success(`已保存 ${imu} ${editDate}`); refresh(); await loadDay(editDate); }
            finally { setBusy(null); }
          }}>保存这一天（自动算对比/误差列）</Button>
        </div>
      )}

      <Space style={{ marginBottom: 8 }}>
        <Typography.Title level={5} style={{ margin: 0 }}>全部记录（{imu}）</Typography.Title>
        <Button size="small" onClick={async () => { const r = await weeklyRecomputeAll(imu); message.success(`已重算 ${r.count} 行`); refresh(); }}>重新计算全部对比/误差列</Button>
      </Space>
      <Table size="small" rowKey="id" loading={isLoading} dataSource={rows ?? []} pagination={false} scroll={{ x: "max-content" }}
        columns={cols.map((c) => ({ title: c, dataIndex: ["data", c], width: 130, ellipsis: true, render: (v: unknown) => (v === "" || v == null ? "" : String(v)) }))}
        onRow={(r) => ({ onClick: () => { setEditDate(r.report_date); loadDay(r.report_date); }, style: { cursor: "pointer" } })} />
    </div>
  );
}

// ── 历史记录 ──────────────────────────────────────────────────────────

function HistoryTab() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ["skin-records"], queryFn: listSkinRecords });
  return (
    <Table size="small" rowKey="id" loading={isLoading} dataSource={data ?? []} pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
      columns={[
        { title: "狗狗", dataIndex: "dog_name" }, { title: "日期", dataIndex: "fill_date" }, { title: "填写人", dataIndex: "filler" }, { title: "机位", dataIndex: "imu", render: (v) => v || "-" },
        { title: "有无毛发稀疏", dataIndex: "has_hair_loss" },
        { title: "颜色/体味/皮损", render: (_, r: SkinRecord) => `${r.color ?? "-"} / ${r.odor ?? "-"} / ${r.lesion ?? "-"}` },
        { title: "分布/面积/毛质", render: (_, r: SkinRecord) => `${r.hair_spot ?? "-"} / ${r.hair_diameter ?? "-"} / ${r.coat ?? "-"}` },
        { title: "问答分", dataIndex: "q_score" },
        { title: "C 值", render: (_, r: SkinRecord) => (r.c_value != null ? <span>{r.c_value} <Tag color={tierColor(r.c_tier)}>{r.c_tier}</Tag>{r.c_source && <Tag style={{ marginLeft: 4 }}>{{ ai: "AI", human: "人工", stats: "csv", manual: "手填" }[r.c_source]}</Tag>}</span> : "-") },
        { title: "AI 版 C", render: (_, r: SkinRecord) => (r.c_value_ai != null ? <span>{r.c_value_ai} <Tag color={tierColor(r.c_tier_ai)}>{r.c_tier_ai}</Tag></span> : "-") },
        { title: "人工版 C", render: (_, r: SkinRecord) => (r.c_value_human != null ? <span>{r.c_value_human} <Tag color={tierColor(r.c_tier_human)}>{r.c_tier_human}</Tag></span> : "-") },
        { title: "ΔC (人工-AI)", render: (_, r: SkinRecord) => (r.c_value_ai != null && r.c_value_human != null ? <span style={{ color: Math.abs(r.c_value_human - r.c_value_ai) >= 10 ? "#ff4d4f" : undefined }}>{(r.c_value_human - r.c_value_ai).toFixed(1)}</span> : "-") },
        { title: "S 总分", render: (_, r: SkinRecord) => (r.s_total != null ? <span>{r.s_total} <Tag color={tierColor(r.s_tier)}>{r.s_tier}</Tag></span> : "-") },
        { title: "保存时间", dataIndex: "updated_at", render: (v: string | null) => v?.replace("T", " ").slice(0, 19) },
        { title: "操作", render: (_, r: SkinRecord) => (
          <Popconfirm title="删除这条记录？" onConfirm={async () => { await deleteSkinRecord(r.id); message.success("已删除"); qc.invalidateQueries({ queryKey: ["skin-records"] }); }}>
            <Button size="small" type="link" danger>删除</Button>
          </Popconfirm>
        ) },
      ]} />
  );
}
