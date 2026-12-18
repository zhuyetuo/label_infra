import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Alert, AutoComplete, Button, Checkbox, Collapse, DatePicker, Descriptions, Divider, Dropdown, Input, InputNumber, Modal, Popover, Popconfirm, Progress, Radio, Segmented, Select, Slider, Space, Table, Tabs,
  Tag, Tooltip, Typography, message,
} from "antd";
import dayjs from "dayjs";
import { QuestionCircleOutlined } from "@ant-design/icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listProjects } from "@/api/projects";
import TrainReviewModal from "@/components/TrainReviewModal";
import { getSavedRange, saveRange } from "@/utils/persistedSize";
import { useAuthStore } from "@/stores/authStore";
import { claimTask, getTask } from "@/api/tasks";
import { listLabels } from "@/api/labels";
import AnnotationWorkspace from "@/components/AnnotationWorkspace";
import TrainLogModal from "@/components/TrainLogModal";
import SizeCurveModal from "@/components/SizeCurveModal";
import TrainCurvesModal, { type TrainCurves } from "@/components/TrainCurvesModal";
import EdgeFootprint from "@/components/EdgeFootprint";
import EdgeDeliveryLedger from "@/components/EdgeDeliveryLedger";
import { TRACKS, TRACK_NAME } from "@/utils/labelTree";
import { fmtSecs } from "@/utils/fmtDuration";
import { NEG_GROUPS, negClassesOf, negGroupOf } from "@/utils/negMining";
import ModelCompare from "@/components/ModelCompare";
import DataPoolPanel from "@/components/DataPoolPanel";
import TestPoolPanel from "@/components/TestPoolPanel";
import { markPoolItems, type PoolReviewMark } from "@/api/dataPool";
import ClassCompare from "@/components/ClassCompare";
import ClassPhysicsEda from "@/components/ClassPhysicsEda";
import PhysicsGateTuner from "@/components/PhysicsGateTuner";
import ModelCatalogOverview from "@/components/ModelCatalogOverview";
import type { LabelDefinition, Task } from "@/types";
import {
  type DatasetCheck,
  checkDataset,
  checkDatasetSegments,
  globalCheckItems,
  removeDatasetSegments,
  syncDatasetConflicts,
  datasetStats,
  type LabelStats,
  type LabelTreeNode,
  type DatasetSegment,
  getDatasetSegments,
  dedupeDataset,
  deleteDataset,
  activateModel, cancelModelVersion, dataBundleInfo, downloadDataBundle, downloadEdgeBundle, downloadArchivedEdgeBundle, listEdgeBundles, listEdgeDeliveries, updateEdgeBundleNote, type EdgeBundleKind, type EdgeBundleRecord, type EdgeDeliveryRecord, exportModelEdge, setModelListed, type EdgeMetrics, type SizeCurve, deleteModelVersion, exportDataset, listDatasets, listModelVersions, submitTrain,
  trainRemap,
  type ModelVersion, type TrainDataset,
  type DatasetStats,
  type TrainReview,
  type TrainDiag,
  updateModelVersionNote,
} from "@/api/training";

/**
 * 模型训练：把「审核通过的标注」导成数据集 → 提交给 imu_train 的 label_service 训练
 * → 训练完启用新模型。整个 AI 辅助标注闭环的最后一环：AI 预标注 → 人工确认/纠正 +
 * 疑似片段确认 → 导出 → 重训 → 启用 → 下一轮预标注更准。
 */

const STATUS_META: Record<ModelVersion["status"], { color: string; label: string }> = {
  queued: { color: "default", label: "排队中" },
  running: { color: "processing", label: "训练中" },
  done: { color: "success", label: "已完成" },
  failed: { color: "error", label: "失败" },
};

const MODEL_TYPES = ["rf", "cnn", "xgb", "lgbm", "catboost", "extratrees", "histgb"];
const MODEL_TYPE_LABEL: Record<string, string> = { rf: "rf（随机森林）", cnn: "cnn（1D-CNN，端侧推荐）", xgb: "xgb（XGBoost）" };

/**
 * 这一段到底是什么类别——取**叶子**（抓挠-躯干），不是根（抓挠）。
 *
 * 导出里存的是整条链 [抓挠, 抓挠-躯干]，而这一屏上面那排 chip（各类别段数）
 * 数的就是叶子。行里却一直显示 labels[0] = 根，于是：
 *   - 类别列永远只有「抓挠」，看不出标到了哪个部位
 *   - 点 chip「抓挠-躯干 15」筛出 0 行（拿叶子名去比根）
 * 两处都用叶子就对上了。老数据/老接口没有 labels，退回 label（那时它就是全部）。
 */
const leafOf = (r: DatasetSegment): string =>
  r.labels?.length ? r.labels[r.labels.length - 1] : r.label;

/** 数据池人工复审的四种结论 + 对不上数据库的（导出时拆/合出来的段） */
type SegReviewState = "in" | "seen" | "bad" | "none" | "unmatched";
const SEG_STATE_META: Record<SegReviewState, { color: string; label: string; hint: string }> = {
  in: { color: "green", label: "已入数据池", hint: "人工复审通过，已经在数据池里，训练时会用到" },
  seen: { color: "blue", label: "看过·未放入", hint: "人看过，认为不适合放进数据池" },
  bad: { color: "red", label: "错乱·不适合", hint: "数据错乱 / 标错了，不能用来训练" },
  none: { color: "default", label: "未看过", hint: "还没人工复审过" },
  unmatched: { color: "default", label: "无法标记", hint: "这条是导出时拆 / 合出来的，数据库里对不上一条标注，改不了它——要改得回任务里改" },
};
const segStateOf = (r: DatasetSegment): SegReviewState =>
  r.item_id == null ? "unmatched" : ((r.review_state ?? "none") as SegReviewState);
const segKey = (r: DatasetSegment) => r.seg_key ?? `${r.task_id}|${r.start}|${r.end}|${leafOf(r)}`;

const EXPORT_RANGE_KEY = "export-date-range";

/** 一个训练类别至少要有这么多段，验证结果才有点参考价值。
 *  训练是按片段分组切分的（同一段不会一半进训练一半进验证），段数太少的话
 *  训练和验证各只分到一两段，模型只见过这一类的一两个样子 */
const MIN_SEGMENTS = 5;

/** 归并表的一行：这次数据里的一个类别（最细那一级） */
type TrainCat = { name: string; n: number; sec: number; root: string; chain: string[]; nShort?: number };
type TrainRow = TrainCat & { key: string; isGroup?: boolean; children?: TrainRow[] };

/** 新版训练流程的默认值（2026-11 用 #23 / #27 的数据按「天 + 项圈」分组交叉验证定的） */
const V2_DEFAULT_FINE = ["进食", "饮水", "甩身体"];
// 抓挠 2.5：系数是乘在每棵树的叶子上的（每棵树再归一化），比乘在平均概率上弱；
// #27 的数据上 2.5 时 pool 那份抓挠按次数 查全 0.78 / 查准 0.92，再大就开始多算抓挠时长
const V2_DEFAULT_SCALE: Record<string, number> = { 抓挠: 2.5, "甩头/抖身": 2 };
/** 新版流程的默认窗口：4 秒（最多 128 点）。#27 的数据上窗口长短比采样率要紧得多 */
const v2Window = (hz: number) => Math.min(128, Math.floor(4 * hz + 1e-9));

/** 提交训练时的那一套选项。按数据集记，另存一份"上一次"给没训过的数据集当起点 */
type TrainOpts = {
  modelType?: string;
  sourceHz?: number;
  hz?: number;
  axes?: number;
  orientFree?: boolean;
  /** 短促动作补齐的类别；undefined = 自动（有比窗口短的片段的训练类别） */
  shortLabels?: string[];
  edgeSize?: boolean;
  edgeTrees?: number | null;
  edgeDepth?: number | null;
  edgeFilters?: string;
  skipSyn?: boolean;
  balance?: string;
  /** 窗口 / 步长（秒），null = 按采样率自动；标签方式；模型超参 */
  windowS?: number | null;
  strideS?: number | null;
  labelMode?: "majority" | "center";
  modelParams?: ModelParams;
  /** 新版训练流程（imu_train src/ml/train_v2.py）+ 它的两项：细分训练的类别、输出校准系数 */
  pipelineV2?: boolean;
  fineLabels?: string[] | null;
  classScale?: Record<string, number>;
  dropGravityLevel?: boolean;
  stillMotionG?: number | null;
  extraDs?: string[];
  extraHz?: Record<string, number>;
  /** 新版流程：一起训练的每份数据集里不用的类别 */
  extraExclude?: Record<string, string[]>;
  remapEdits?: Record<string, string>;
};
const TRAIN_OPTS_KEY = "train-submit-opts";
type ModelParams = { n_estimators?: number | null; max_depth?: number | null; min_samples_leaf?: number | null; max_features?: string | null };
/** 不填时算法侧按采样率挑的默认窗口 / 步长（跟 label_service/jobs.window_args 一致：整数点数，非整数时取 2 的幂） */
const autoWin = (hz: number, sec: number) => (Number.isInteger(sec * hz) ? sec : 2 ** Math.round(Math.log2(sec * hz)) / hz);

/** 归并习惯：某个类别上次训练时算作了什么（舔-大腿内侧 → 舔）。跨数据集记——
 *  新导的数据集里同名的类别直接按上次的来，不用每份都从头选一遍。"" = 上次选了不参与 */
const REMAP_HABITS_KEY = "train-remap-habits";
function loadRemapHabits(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(REMAP_HABITS_KEY) || "null");
    if (v && typeof v === "object") return v;
  } catch {
    // 坏了当没记过
  }
  return {};
}
function saveRemapHabits(edits: Record<string, string>) {
  try {
    localStorage.setItem(REMAP_HABITS_KEY, JSON.stringify({ ...loadRemapHabits(), ...edits }));
  } catch {
    // 存不下不影响训练
  }
}

function loadTrainOpts(): { byDataset: Record<string, TrainOpts>; last: TrainOpts | null } {
  try {
    const v = JSON.parse(localStorage.getItem(TRAIN_OPTS_KEY) || "null");
    if (v && typeof v === "object") return { byDataset: v.byDataset ?? {}, last: v.last ?? null };
  } catch {
    // 存的东西坏了不该让弹窗打不开，当没存过
  }
  return { byDataset: {}, last: null };
}

function saveTrainOpts(dataset: string, opts: TrainOpts) {
  try {
    const cur = loadTrainOpts();
    // 先删再插：对象的键按**首次**插入的顺序排，直接覆盖不会把它挪到末尾，
    // 下面"只留最近 30 份"就会把刚用过的那份当成最老的删掉
    delete cur.byDataset[dataset];
    cur.byDataset[dataset] = opts;
    // 数据集会越攒越多：只留最近 30 份的，免得 localStorage 被撑满
    const names = Object.keys(cur.byDataset);
    if (names.length > 30) {
      for (const n of names.slice(0, names.length - 30)) delete cur.byDataset[n];
    }
    const { modelType, sourceHz, hz, axes, orientFree, shortLabels, edgeSize, skipSyn, edgeTrees, edgeDepth, edgeFilters, balance } = opts;
    cur.last = { modelType, sourceHz, hz, axes, orientFree, shortLabels, edgeSize, skipSyn, edgeTrees, edgeDepth, edgeFilters, balance };
    localStorage.setItem(TRAIN_OPTS_KEY, JSON.stringify(cur));
  } catch {
    // 存不了就算了，不影响这次提交
  }
}

/** 「不参与训练」那一项的值。存进表里是空字符串，但空字符串当不了 Select 的
 *  value（antd 当成"没选"），所以下拉里用这个哨兵 */
const DROP = "__drop__";
/** 下拉选项按 value 去重，留第一个（上级排在前面，同名的「并进 X」就不再出现） */
const dedupeOpts = <T extends { value: string }>(opts: T[]): T[] => {
  const seen = new Set<string>();
  return opts.filter((o) => (seen.has(o.value) ? false : (seen.add(o.value), true)));
};
/** 大类那一行「整组各自成一类」的哨兵值 */
const KEEP_EACH = "__keep_each__";

/** "32,64,128" / "32/64/128" → [32,64,128]；填得不对就 null（用默认） */
function parseFilters(s: string): number[] | null {
  const xs = s.split(/[,，/\s]+/).map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x) && x > 0);
  return xs.length === 3 ? xs : null;
}

export default function Training() {
  const qc = useQueryClient();
  // 项目页的「两版对比」直接跳到这里，带 ?tab=cmp&ab=1&project=ID：
  // 落在模型对比页签、默认打开两个版本互比、并预填这个项目
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState(params.get("tab") || "cmp");
  const [expandedLabelDs, setExpandedLabelDs] = useState<Record<string, boolean>>({});
  const [poolKind, setPoolKind] = useState<"train" | "test">(params.get("pool") === "test" ? "test" : "train");
  const initDsRef = useRef<string | null>(params.get("ds"));
  const initTaskRef = useRef<{ taskId: number; seekMs: number | null; segId: number | null; labelId: number | null } | null>(
    params.get("task")
      ? {
          taskId: Number(params.get("task")),
          seekMs: params.get("seek") != null ? Number(params.get("seek")) : null,
          segId: params.get("seg") != null ? Number(params.get("seg")) : null,
          labelId: params.get("labelId") != null ? Number(params.get("labelId")) : null,
        }
      : null
  );
  const abMode = params.get("ab") === "1";
  const abProject = Number(params.get("project")) || undefined;
  const { data: datasets, isLoading: loadingDs } = useQuery({ queryKey: ["train-datasets"], queryFn: listDatasets });
  const { data: versions, isLoading: loadingV } = useQuery({
    queryKey: ["model-versions"],
    queryFn: listModelVersions,
    // 有任务在跑就 10 秒刷一次
    refetchInterval: (q) =>
      (q.state.data ?? []).some((v: ModelVersion) => v.status === "queued" || v.status === "running") ? 10_000 : false,
  });
  const { data: edgeDeliveries = [] } = useQuery({
    queryKey: ["edge-deliveries"],
    queryFn: listEdgeDeliveries,
  });
  const deliveriesByVersion = useMemo(() => {
    const map = new Map<number, EdgeDeliveryRecord[]>();
    for (const d of edgeDeliveries) {
      if (!d.version_id) continue;
      const arr = map.get(d.version_id) ?? [];
      arr.push(d);
      map.set(d.version_id, arr);
    }
    return map;
  }, [edgeDeliveries]);

  const confirmDeleteVersion = (v: ModelVersion) => {
    const recs = deliveriesByVersion.get(v.id) ?? [];
    const deliveredRecs = recs.filter((r) => r.status === "delivered");
    const baselineRecs = recs.filter((r) => r.status === "baseline");
    const isProtected = deliveredRecs.length > 0 || baselineRecs.length > 0;
    const tagLabel = deliveredRecs.length > 0 ? "已交付刘工" : "对照基准";

    Modal.confirm({
      title: isProtected
        ? `⚠️ 危险操作：第 #${v.id} 版（train${v.algo_job_id}）${tagLabel}，确定要删？`
        : `删除第 #${v.id} 版模型（train${v.algo_job_id}）？`,
      width: isProtected ? 540 : 440,
      content: (
        <div style={{ marginTop: 8 }}>
          {isProtected && (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 12 }}
              message={`该版本在端侧交付台账中标记为「${tagLabel}」`}
              description={
                <div style={{ fontSize: 12 }}>
                  {(deliveredRecs.length > 0 ? deliveredRecs : baselineRecs).map((r) => (
                    <div key={r.id}>
                      • {r.delivered_at}（{r.recipient || "刘工"}）：{r.summary || "端侧交付包"}
                    </div>
                  ))}
                  <div style={{ marginTop: 6, fontWeight: 600 }}>
                    删除后模型权重会永久丢失，后续无法基于此版本重新打包或复现！
                  </div>
                </div>
              }
            />
          )}
          <div>
            算法机上这一版的模型、预处理数据、日志都会删掉，这条训练记录也会一并删除，删了找不回来。
          </div>
        </div>
      ),
      okText: "继续删除（进入二次确认）",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: () => {
        Modal.confirm({
          title: `二次最终确认：永久删除第 #${v.id} 版？`,
          content: (
            <div>
              <div>此操作不可撤销！确定要彻底删除第 #{v.id} 版（train{v.algo_job_id}）的所有文件与记录吗？</div>
              {isProtected && (
                <div style={{ color: "#cf1322", fontWeight: 600, marginTop: 8 }}>
                  再次提醒：该模型已标记为「{tagLabel}」，强烈建议保留！
                </div>
              )}
            </div>
          ),
          okText: "确认永久删除",
          cancelText: "我再想想",
          okButtonProps: { danger: true },
          onOk: async () => {
            const r = await deleteModelVersion(v.id);
            message.success(`已删除，清掉了 ${r.deleted.length} 处文件`);
            qc.invalidateQueries({ queryKey: ["model-versions"] });
          },
        });
      },
    });
  };
  const { data: projects } = useQuery({ queryKey: ["projects"], queryFn: listProjects });

  // 数据集里的「各类别段数」只有名字和数量（meta.labels 就是 {名字: 段数}），
  // 拿不到颜色，于是一排全是灰底 tag，扫一眼分不出哪个是抓挠哪个是睡觉。
  // 这里按名字去平台的标签定义里查颜色。
  //
  // 为什么在前端查、而不是导出时把颜色写进 meta：meta 是导出那一刻定死的，
  // 已经导好的数据集补不上；而且颜色是会改的，改完老数据集还留着旧颜色，
  // 跟别处对不上。现查就永远跟当前一致。
  //
  // 不传 project_id = 拿全部项目的标签。同一个名字在不同项目里颜色可能不同，
  // 取用得最多的那个——跟导入脚本借颜色的规则一致。
  // 类别统计：可以看单份、选中的几份、或者全部。
  // 为什么要能跨数据集看：单份数据集的均衡度没什么意义——真正要回答的是
  // 「我手上所有训练数据加起来，抓挠占多少」，而数据是一批批攒的，
  // 答案只能跨数据集看。不够就补采，太多就砍。
  const [statsFor, setStatsFor] = useState<string[] | null>(null); // null=关着, []=全部
  const [pickedDs, setPickedDs] = useState<string[]>([]);
  const { data: stats, isFetching: loadingStats } = useQuery({
    queryKey: ["ds-stats", statsFor],
    queryFn: () => datasetStats(statsFor ?? []),
    enabled: statsFor !== null,
  });

  const { data: allLabels } = useQuery({ queryKey: ["labels", "all"], queryFn: () => listLabels() });
  const labelColor = useMemo(() => {
    const votes = new Map<string, Map<string, number>>();
    for (const l of allLabels ?? []) {
      if (!l.color) continue;
      const m = votes.get(l.display_name) ?? new Map<string, number>();
      m.set(l.color, (m.get(l.color) ?? 0) + 1);
      votes.set(l.display_name, m);
    }
    const out = new Map<string, string>();
    votes.forEach((m, name) => {
      out.set(name, [...m.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    });
    const fallback: Record<string, string> = {
      "喘气": "#08979c",
      "小跑": "#d48806",
      "玩耍": "#eb2f96",
      "溜达": "#ad6800",
      "叼物": "#531dab",
      "拔河": "#722ed1",
      "趴卧": "#4a6572",
    };
    return (name: string) => {
      const exact = out.get(name);
      if (exact) return exact;
      if (name.includes("-")) {
        const idx = name.indexOf("-");
        const root = name.slice(0, idx);
        const sub = name.slice(idx + 1);
        return out.get(sub) ?? fallback[sub] ?? out.get(root);
      }
      return fallback[name];
    };
  }, [allLabels]);

  const [exportOpen, setExportOpen] = useState(false);
  const [name, setName] = useState("");
  // 日期范围可以清空。项目名跟日期不是一回事——导进来的项目名是日期区间
  // （2026_7_17-2026_7_29_old），还有按狗命名的（..._imu4_xiaoman_unwear_old），
  // 只按日期圈根本圈不准，得能直接挑项目。
  // 日期范围记住上次选的：数据是一批批攒的，导的往往就是同一个区间
  // （这几天新采的那批），每开一次弹窗重挑一遍日历纯属浪费。
  // 没存过才退回"最近 30 天"
  const [range, setRange] = useState<[dayjs.Dayjs, dayjs.Dayjs] | null>(() => {
    const saved = getSavedRange(EXPORT_RANGE_KEY);
    return saved ? [dayjs(saved[0]), dayjs(saved[1])] : [dayjs().subtract(30, "day"), dayjs()];
  });
  const pickRange = (v: [dayjs.Dayjs, dayjs.Dayjs] | null) => {
    setRange(v);
    saveRange(EXPORT_RANGE_KEY, v ? [v[0].format("YYYY-MM-DD"), v[1].format("YYYY-MM-DD")] : null);
  };
  const [projectIds, setProjectIds] = useState<number[]>([]);
  const [includeSubmitted, setIncludeSubmitted] = useState(false);
  const [exporting, setExporting] = useState(false);

  const [trainFor, setTrainFor] = useState<TrainDataset | null>(null);
  // 一起训练的其它数据集。**单独一份常常训不了**：按片段取只收人确认过的片段，
  // 而没人会去确认「活动」「睡觉」，整份只有正样本，分类器没有可对比的负类
  const [extraDs, setExtraDs] = useState<string[]>([]);
  // 每份额外数据集自己的真实采样率。**不能跟主批次一刀切**：老批次是 16Hz
  // 导出的，新的 NAS 原始数据是 50Hz，报错了合并时就按错的采样率重采样
  const [extraHz, setExtraHz] = useState<Record<string, number>>({});
  // 新版流程：一起训练的数据集里哪几类不用（老数据标得粗的那几类，比如抓挠间隙被标成「活动」）
  const [extraExclude, setExtraExclude] = useState<Record<string, string[]>>({});
  // 类别归并 {原名: 新名}。细类太少就并进兄弟类别，不训的行为折进「活动」当负样本
  const [remapEdits, setRemapEdits] = useState<Record<string, string>>({});
  const [modelType, setModelType] = useState("rf");
  const [sourceHz, setSourceHz] = useState<number>(50);
  // 用几轴。6=加速度+陀螺仪（默认），3=只用加速度——**端侧只有加速度计时用 3**
  // 默认 3 轴：板子按只开加速度计设计，陀螺仪费电，只按策略短时开（每天合计 ≤2 小时，不然到不了 45 天续航）
  const [axes, setAxes] = useState<number>(3);
  // 方向无关：输入只用跟佩戴方向无关的量 + 训练集随机旋转增强。用户怎么戴都不限制，默认开
  const [orientFree, setOrientFree] = useState(true);
  // 短促动作补齐：null = 自动（有比窗口短的片段的那些训练类别——不按名字猜，抓挠也常常很短）
  const [shortLabels, setShortLabels] = useState<string[] | null>(null);
  // 端侧尺寸：限深限棵数，模型才塞得进板子（给模型留的 flash 约 128KB）
  const [edgeSize, setEdgeSize] = useState(false);
  // 端侧尺寸里具体的规格。空 = 默认（rf 20 棵 × 深 10；cnn filters 32/64/128）。
  // 体积曲线那页点一格会把它填进来
  const [edgeTrees, setEdgeTrees] = useState<number | null>(null);
  const [edgeDepth, setEdgeDepth] = useState<number | null>(null);
  const [edgeFilters, setEdgeFilters] = useState<string>("");
  const [curveFor, setCurveFor] = useState<ModelVersion | null>(null);
  const [trainCurveFor, setTrainCurveFor] = useState<ModelVersion | null>(null);
  const [hz, setHz] = useState<number>(16);
  const [skipSyn, setSkipSyn] = useState(false);
  // 类别均衡：none / min / cap:N。默认不动——砍数据会丢多样性，先看训练集统计和回放再决定
  const [balance, setBalance] = useState<string>("none");
  // 窗口 / 步长（秒，null = 按采样率自动）、窗口怎么打标签、模型超参
  const [windowS, setWindowS] = useState<number | null>(null);
  const [strideS, setStrideS] = useState<number | null>(null);
  const [labelMode, setLabelMode] = useState<"majority" | "center">("majority");
  const [modelParams, setModelParams] = useState<ModelParams>({});
  // 新版训练流程：按真实时间切窗口、细分训练合并输出、输出校准、按（天, 项圈）分组验证。默认开
  const [pipelineV2, setPipelineV2] = useState(true);
  // 细分训练：null = 默认（进食 / 饮水 / 甩身体 里这次数据有、而且被并进别的类的）
  const [fineLabels, setFineLabels] = useState<string[] | null>(null);
  const [classScale, setClassScale] = useState<Record<string, number>>(V2_DEFAULT_SCALE);
  // 不用重力绝对大小（imu_train train_v2 的 drop_gravity_level）
  const [dropGravityLevel, setDropGravityLevel] = useState(false);
  // 静止 / 活动按动作强度分（imu_train train_v2 的 still_motion_g）：null = 按人标的
  const [stillMotionG, setStillMotionG] = useState<number | null>(null);
  // 可选：GPU 自动寻优（默认关闭；开启时自动两阶段扫采样率 × 窗口步长并记录排行）
  const [autoTuneEnabled, setAutoTuneEnabled] = useState(false);
  const [autoTuneHz, setAutoTuneHz] = useState<number[]>([20, 25, 26, 28, 30]);
  const [autoTuneWS, setAutoTuneWS] = useState<string[]>(["3:0.5", "4:0.5", "6:0.5"]);
  const [autoTuneMetric, setAutoTuneMetric] = useState<"focus_f1" | "macro_f1">("focus_f1");
  /** 打开新版流程时把相关参数摆到实验定下来的那套 */
  const useV2Defaults = () => {
    setModelType("rf");
    setHz(20);
    setEdgeSize(true);
    setEdgeTrees(20);
    setEdgeDepth(8);
    setWindowS(null);
    setStrideS(null);
  };
  const [reviewFor, setReviewFor] = useState<ModelVersion | null>(null);
  const [tag, setTag] = useState("");
  // 默认就是最高质量那一档：片段审核里一条条点了「通过」的。训练集的质量决定模型的上限，
  // 宁可少，不要没人把过关的
  const [scope, setScope] = useState<"approved" | "reviewed" | "seg_approved">("seg_approved");
  // 互斥轨的折叠：默认按 行为 > 运动 > 姿态 折成一个时刻一个标签（RF 单标签）；
  // 不折叠 = 各轨原样导，给分轨训练用。没分轨的项目两种一样
  const [flatten, setFlatten] = useState(true);
  const [trackPriority, setTrackPriority] = useState<string[]>(["behavior", "motion", "posture"]);
  // 减量：预览表里每个大类一个滑块，拖到想留多少（秒）。导出时按段抽到这个量。
  // 「自动」按钮按倍数先摆一遍，人再微调
  const [reduceTargets, setReduceTargets] = useState<Record<string, number>>({});
  const [reduceFactor, setReduceFactor] = useState(3);
  const [submitting, setSubmitting] = useState(false);
  // 导出完最想知道的是"到底进去了什么、什么被跳过了"。这些数都在 meta.json 里，
  // 之前只是没地方看——尤其是 warnings，哪个任务因为什么被跳过全写在里面
  const [dsDetail, setDsDetail] = useState<TrainDataset | null>(null);
  // 换一份数据集看，上一份的体检结果不能留着——数字对不上人会当成这一份的

  // 片段明细按需拉：一份数据集几千段，跟列表一起拉没必要
  const { data: dsSegs, isFetching: loadingSegs } = useQuery({
    queryKey: ["dataset-segments", dsDetail?.name],
    queryFn: () => getDatasetSegments(dsDetail!.name),
    enabled: dsDetail != null,
  });

  // 重叠表里只有绝对时间字符串，没有 start_ms，没法直接把工作台开到那一刻。
  // 片段明细里有（老数据集的由接口现算补上），按 任务+起始时间 对一下就能拿到。
  const msOfSeg = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of dsSegs?.rows ?? []) {
      if (r.start_ms != null) m.set(`${r.task_id}|${r.start}`, r.start_ms);
    }
    return (taskId: number, start: string) => m.get(`${taskId}|${start}`);
  }, [dsSegs]);

  const [segLabel, setSegLabel] = useState<string | null>(() => params.get("segLabel"));
  // 核对数据集时发现要改起止，直接把工作台开在这一页——不然得记下任务号，
  // 切到项目/任务页翻出来，再拖进度条找那一刻
  const [wsTask, setWsTask] = useState<Task | null>(null);
  const [wsLabels, setWsLabels] = useState<LabelDefinition[]>([]);
  const [wsSeekMs, setWsSeekMs] = useState<number | null>(null);
  const [wsOpening, setWsOpening] = useState<number | null>(null);
  const userId = useAuthStore((st) => st.userInfo?.id);
  // item：从数据池点「看」——打开就循环那一段（波形浮窗弹出来，能直接改类别 / 起止），片段列表只看那一类
  const [wsSeg, setWsSeg] = useState<{ id: number; labelId: number } | null>(null);
  const openTask = async (
    taskId: number,
    seekMs?: number | null,
    item?: { id: number; labelId?: number; labelName?: string }
  ) => {
    setWsOpening(taskId);
    try {
      const t = await getTask(taskId);
      const lbs = await listLabels(t.project_id);
      setWsLabels(lbs);
      if (item) {
        const lid = item.labelId ?? lbs.find((l) => l.display_name === item.labelName)?.id;
        setWsSeg(lid != null ? { id: item.id, labelId: lid } : null);
      } else {
        setWsSeg(null);
      }
      if (item || seekMs != null) {
        try {
          sessionStorage.removeItem(`seg-panel:${taskId}`);
        } catch {
          /* 无所谓 */
        }
      }
      setWsSeekMs(item ? null : seekMs ?? null);
      setWsTask(t);
    } finally {
      setWsOpening(null);
    }
  };
  // 体检要扫全量片段做两两比对，比列明细贵，所以点了才跑
  const [checking, setChecking] = useState(false);
  const [checkRes, setCheckRes] = useState<DatasetCheck | null>(null);
  const runCheck = async (n: string) => {
    setChecking(true);
    try {
      setCheckRes(await checkDataset(n));
    } finally {
      setChecking(false);
    }
  };
  // 数据集详情工作区：保持与最新 datasets 列表同步（拿掉片段后统计实时刷新）
  const activeDs = useMemo(
    () => (dsDetail ? datasets?.find((x) => x.name === dsDetail.name) ?? dsDetail : null),
    [dsDetail, datasets]
  );
  const [dsDetailTab, setDsDetailTab] = useState<"segments" | "health" | "models">(() => { const v = params.get("dsTab"); return v === "health" || v === "models" ? v : "segments"; });
  // 训练数据集列表筛选
  const [dsFilterKind, setDsFilterKind] = useState<"all" | "active" | "hardneg" | "archived" | "public">("all");
  const [dsFilterSite, setDsFilterSite] = useState<string | null>(null);
  const [dsFilterSize, setDsFilterSize] = useState<string | null>(null);
  const [dsFilterWear, setDsFilterWear] = useState<string | null>(null);
  const [dsFilterHz, setDsFilterHz] = useState<string | null>(null);
  const [dsFilterKw, setDsFilterKw] = useState("");
  const [segDog, setSegDog] = useState<string | null>(() => params.get("segDog"));
  const [segSite, setSegSite] = useState<string | null>(() => params.get("segSite"));
  const [segDateRange, setSegDateRange] = useState<[dayjs.Dayjs | null, dayjs.Dayjs | null] | null>(() => {
    const f = params.get("segFrom");
    const t = params.get("segTo");
    if (!f && !t) return null;
    return [f ? dayjs(f) : null, t ? dayjs(t) : null];
  });
  const [segChecked, setSegChecked] = useState<"all" | "yes" | "no">(() => { const v = params.get("segChecked"); return v === "all" || v === "yes" || v === "no" ? v : "all"; });
  const [segGroupByTask, setSegGroupByTask] = useState(() => params.get("segGrp") !== "0");
  const [segShortOnly, setSegShortOnly] = useState(() => params.get("segShort") === "1");
  const [segDirtyOnly, setSegDirtyOnly] = useState(() => params.get("segDirty") === "1");
  const [segState, setSegState] = useState<SegReviewState | "all">(() => (params.get("segState") as SegReviewState | "all") || "all");
  const [segPage, setSegPage] = useState<number>(() => Math.max(1, Number(params.get("segPage")) || 1));
  const [lastViewedGroupKey, setLastViewedGroupKey] = useState<string | null>(() => params.get("lvg"));
  const [lastViewedSegKey, setLastViewedSegKey] = useState<string | null>(() => params.get("lvs"));
  const [segMutating, setSegMutating] = useState(false);
  const openDsDetail = (d: TrainDataset) => {
    if (dsDetail?.name === d.name) {
      setDsDetail(null);
      return;
    }
    setCheckRes(null);
    setSegLabel(null);
    setSegDog(null);
    setSegSite(null);
    setSegDateRange(null);
    setLastViewedGroupKey(null);
    setLastViewedSegKey(null);
    setSegPage(1);
    setSegChecked("all");
    setSegShortOnly(false);
    setSegState("all");
    setPickedSegKeys([]);
    setDsDetailTab("segments");
    setDsDetail(d);
  };
  // 刷新恢复：从 URL 自动还原打开的数据集与工作台任务
  useEffect(() => {
    if (!initDsRef.current || !datasets?.length) return;
    const found = datasets.find((x) => x.name === initDsRef.current);
    initDsRef.current = null;
    if (found) setDsDetail(found);
  }, [datasets]);

  useEffect(() => {
    const t = initTaskRef.current;
    if (!t || !Number.isFinite(t.taskId) || t.taskId <= 0) return;
    initTaskRef.current = null;
    void openTask(
      t.taskId,
      t.seekMs,
      t.segId != null && t.labelId != null ? { id: t.segId, labelId: t.labelId } : undefined
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 双向同步当前页面状态到 URL，刷新后原样回到当前页面
  useEffect(() => {
    const next = new URLSearchParams();
    next.set("tab", tab);
    if (abMode) next.set("ab", "1");
    if (abProject) next.set("project", String(abProject));
    if (tab === "pool" && poolKind === "test") next.set("pool", "test");
    if (tab === "ds" && activeDs) {
      next.set("ds", activeDs.name);
      if (dsDetailTab !== "segments") next.set("dsTab", dsDetailTab);
      if (segLabel) next.set("segLabel", segLabel);
      if (segDog) next.set("segDog", segDog);
      if (segSite) next.set("segSite", segSite);
      if (segDateRange?.[0]) next.set("segFrom", segDateRange[0].format("YYYY-MM-DD"));
      if (segDateRange?.[1]) next.set("segTo", segDateRange[1].format("YYYY-MM-DD"));
      if (segChecked !== "all") next.set("segChecked", segChecked);
      if (!segGroupByTask) next.set("segGrp", "0");
      if (segShortOnly) next.set("segShort", "1");
      if (segDirtyOnly) next.set("segDirty", "1");
      if (segState !== "all") next.set("segState", segState);
      if (segPage > 1) next.set("segPage", String(segPage));
      if (lastViewedGroupKey) next.set("lvg", lastViewedGroupKey);
      if (lastViewedSegKey) next.set("lvs", lastViewedSegKey);
    }
    if (wsTask) {
      next.set("task", String(wsTask.id));
      if (wsSeg) {
        next.set("seg", String(wsSeg.id));
        next.set("labelId", String(wsSeg.labelId));
      } else if (wsSeekMs != null) {
        next.set("seek", String(Math.round(wsSeekMs)));
      }
    }
    const curStr = params.toString();
    const nextStr = next.toString();
    if (curStr !== nextStr) {
      setParams(next, { replace: true });
    }
  }, [tab, poolKind, abMode, abProject, activeDs, dsDetailTab, segLabel, segDog, segSite, segDateRange, segChecked, segGroupByTask, segShortOnly, segDirtyOnly, segState, segPage, lastViewedGroupKey, lastViewedSegKey, wsTask, wsSeg, wsSeekMs, params, setParams]);

  // 数据池复审：在数据集里一条条看，标「已入池 / 看过没放 / 错乱 / 没看过」
  const [pickedSegKeys, setPickedSegKeys] = useState<string[]>([]);
  const [markingPool, setMarkingPool] = useState(false);
  const segDogOptions = useMemo(
    () => Array.from(new Set((dsSegs?.rows ?? []).map((r) => r.dog_name).filter(Boolean) as string[])).sort(),
    [dsSegs]
  );
  const segSiteOptions = useMemo(
    () => Array.from(new Set((dsSegs?.rows ?? []).map((r) => r.site_name).filter(Boolean) as string[])).sort(),
    [dsSegs]
  );
  // 先按类别/狗/场地/日期/时长/数据池筛选（不含抽检状态），保证分组统计总数与已看进度永远稳定不跳变
  const segBaseRows = useMemo(() => {
    const dFrom = segDateRange?.[0]?.format("YYYY-MM-DD") ?? null;
    const dTo = segDateRange?.[1]?.format("YYYY-MM-DD") ?? null;
    return (dsSegs?.rows ?? [])
      .filter((r) => {
        if (segLabel && leafOf(r) !== segLabel) return false;
        if (segState !== "all" && segStateOf(r) !== segState) return false;
        if (segDog && r.dog_name !== segDog) return false;
        if (segSite && r.site_name !== segSite) return false;
        if (segShortOnly && !(r.seconds != null && r.seconds < 2)) return false;
        if (segDirtyOnly && !r.dirty_reason) return false;
        if (dFrom || dTo) {
          const day = (r.start || "").slice(0, 10);
          if (dFrom && day < dFrom) return false;
          if (dTo && day > dTo) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (segDirtyOnly) {
          const sa = a.dirty_level === "error" ? 2 : a.dirty_level === "warning" ? 1 : 0;
          const sb = b.dirty_level === "error" ? 2 : b.dirty_level === "warning" ? 1 : 0;
          if (sb !== sa) return sb - sa;
          return (b.seconds ?? 0) - (a.seconds ?? 0);
        }
        return String(b.start || "").localeCompare(String(a.start || ""));
      });
  }, [dsSegs, segLabel, segState, segDog, segSite, segDateRange, segShortOnly, segDirtyOnly]);

  const segRows = useMemo(
    () =>
      segBaseRows.filter((r) => {
        const isJustViewed = lastViewedSegKey && segKey(r) === lastViewedSegKey;
        if (segChecked !== "all" && !isJustViewed && (segChecked === "yes" ? !r.checked : !!r.checked)) return false;
        return true;
      }),
    [segBaseRows, segChecked, lastViewedSegKey]
  );

  const groupedSegRows = useMemo(() => {
    const map = new Map<string, {
      groupKey: string;
      task_id: number;
      sample_code: string;
      dog_name: string | null | undefined;
      dog_size: string | null | undefined;
      site_name: string | null | undefined;
      leaf: string;
      rows: DatasetSegment[];
      keys: string[];
      checkedCount: number;
      totalSeconds: number;
      firstStart: string;
      lastEnd: string;
    }>();
    for (const r of segBaseRows) {
      const leaf = leafOf(r);
      const gk = `${r.task_id}|${leaf}`;
      const cur = map.get(gk);
      const k = segKey(r);
      if (!cur) {
        map.set(gk, {
          groupKey: gk,
          task_id: r.task_id,
          sample_code: r.sample_code,
          dog_name: r.dog_name,
          dog_size: r.dog_size,
          site_name: r.site_name,
          leaf,
          rows: [r],
          keys: [k],
          checkedCount: r.checked ? 1 : 0,
          totalSeconds: r.seconds ?? 0,
          firstStart: r.start || "",
          lastEnd: r.end || "",
        });
      } else {
        cur.rows.push(r);
        cur.keys.push(k);
        if (r.checked) cur.checkedCount += 1;
        cur.totalSeconds = Math.round((cur.totalSeconds + (r.seconds ?? 0)) * 100) / 100;
        if (r.start && (!cur.firstStart || r.start < cur.firstStart)) cur.firstStart = r.start;
        if (r.end && (!cur.lastEnd || r.end > cur.lastEnd)) cur.lastEnd = r.end;
      }
    }
    return Array.from(map.values())
      .filter((g) => {
        if (segChecked === "all") return true;
        if (lastViewedGroupKey && g.groupKey === lastViewedGroupKey) return true;
        if (segChecked === "yes") return g.checkedCount === g.rows.length;
        return g.checkedCount < g.rows.length;
      })
      .sort((a, b) => (b.lastEnd || b.firstStart).localeCompare(a.lastEnd || a.firstStart));
  }, [segBaseRows, segChecked, lastViewedGroupKey]);
  const { dsItemIdSet, checkedItemIdSet, dsItemKeyById } = useMemo(() => {
    const idSet = new Set<number>();
    const ckSet = new Set<number>(dsSegs?.global_checked_item_ids ?? []);
    const keyById = new Map<number, string[]>();
    for (const r of dsSegs?.rows ?? []) {
      if (r.item_id != null) {
        idSet.add(r.item_id);
        const list = keyById.get(r.item_id);
        const k = segKey(r);
        if (list) list.push(k);
        else keyById.set(r.item_id, [k]);
        if (r.checked) ckSet.add(r.item_id);
      }
    }
    return { dsItemIdSet: idSet, checkedItemIdSet: ckSet, dsItemKeyById: keyById };
  }, [dsSegs]);
  const checkChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const toggleCheckSegs = (keys: string[], checked: boolean) => {
    if (!activeDs || !keys.length) return;
    const dsName = activeDs.name;
    const keySet = new Set(keys);
    // 乐观更新：瞬间亮绿「✓ 已抽检」
    qc.setQueryData(["dataset-segments", dsName], (old: typeof dsSegs) => {
      if (!old) return old;
      const rows = old.rows.map((r) =>
        keySet.has(segKey(r))
          ? { ...r, checked, checked_scope: checked ? ("local" as const) : null, checked_source: checked ? dsName : null }
          : r
      );
      const n_checked = rows.filter((r) => r.checked).length;
      return { ...old, rows, n_checked };
    });
    const iids = (dsSegs?.rows ?? [])
      .filter((r) => keySet.has(segKey(r)) && r.item_id != null)
      .map((r) => r.item_id!);
    // 串行化写入队列：防止连续看多条或关闭工作台时的拉取把刚写好的抽检覆盖掉
    checkChainRef.current = checkChainRef.current
      .catch(() => {})
      .then(async () => {
        setSegMutating(true);
        try {
          await checkDatasetSegments(dsName, keys, checked, iids);
        } catch (err) {
          message.error(`保存抽检状态失败：${(err as Error)?.message || "网络异常"}`);
          await qc.invalidateQueries({ queryKey: ["dataset-segments", dsName] });
        } finally {
          setSegMutating(false);
        }
      });
  };
  const removeSegs = async (keys: string[]) => {
    if (!activeDs || !keys.length) return;
    setSegMutating(true);
    try {
      const res = await removeDatasetSegments(activeDs.name, keys);
      message.success(`已从数据集拿掉 ${res.removed} 条片段（剩余 ${res.n_segments} 段 / ${res.total_hours}h）`);
      setPickedSegKeys((prev) => prev.filter((k) => !keys.includes(k)));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["dataset-segments", activeDs.name] }),
        qc.invalidateQueries({ queryKey: ["train-datasets"] }),
      ]);
    } finally {
      setSegMutating(false);
    }
  };
  const segCounts = useMemo(() => {
    const c: Record<SegReviewState, number> = { in: 0, seen: 0, bad: 0, none: 0, unmatched: 0 };
    for (const r of dsSegs?.rows ?? []) c[segStateOf(r)] += 1;
    return c;
  }, [dsSegs]);
  const pickedItemIds = useMemo(() => {
    const keys = new Set(pickedSegKeys);
    return Array.from(
      new Set((dsSegs?.rows ?? []).filter((r) => keys.has(segKey(r)) && r.item_id != null).map((r) => r.item_id!))
    );
  }, [pickedSegKeys, dsSegs]);
  const markSegs = async (ids: number[], mark: PoolReviewMark) => {
    if (!ids.length) return;
    setMarkingPool(true);
    try {
      const r = await markPoolItems(ids, mark);
      message.success(`已标记 ${r.marked} 条`);
      setPickedSegKeys([]);
      await qc.invalidateQueries({ queryKey: ["dataset-segments", dsDetail?.name] });
      qc.invalidateQueries({ queryKey: ["data-pool"] });
    } finally {
      setMarkingPool(false);
    }
  };
  const [deduping, setDeduping] = useState(false);
  const runDedupe = async (n: string) => {
    setDeduping(true);
    try {
      const r = await dedupeDataset(n);
      message.success(
        `去重完成：合并同类别重叠 ${r.merged} 段，去掉被细类盖住的粗类段 ${r.removed_parent} 条（动过 ${r.tasks_changed} 个任务）`
      );
      qc.invalidateQueries({ queryKey: ["dataset-segments", n] });
      qc.invalidateQueries({ queryKey: ["data-pool"] });
      if (r.merged || r.removed_parent) {
        message.warning("改的是源标注；要重新导出这份数据集，去重才会落进训练文件", 8);
      }
    } finally {
      setDeduping(false);
    }
  };
  const [detail, setDetail] = useState<ModelVersion | null>(null);
  // 看哪一版的实时日志。提交训练成功后直接打开——人提交完最想知道的就是
  // "它开始跑了没、跑到哪了"，不该让他再去列表里找
  const [logFor, setLogFor] = useState<number | null>(null);

  // 调试时同一套参数要导好几遍，每次重敲一遍条件很烦。上次用的条件存下来，
  // 下次打开直接是它（项目/取法/含待审核/折叠），不用重挑一遍。
  //
  // **名字是例外，每次都给新的时间戳。** 沿用上次那个名字听着方便，代价是
  // 再导一次会**原地覆盖**那个目录——而「训练记录」里可能正引用着它，覆盖之后
  // 那条记录指向的就不是当初训练用的数据了，且看不出来。想覆盖是合理需求，
  // 但得是明说的，所以放到下面「沿用上次」那个按钮上，按钮上写清会覆盖。
  const EXPORT_FORM_KEY = "train-export-form";
  const [lastName, setLastName] = useState<string | null>(null);
  useEffect(() => {
    if (!exportOpen) return;
    if (name) return;
    try {
      const raw = localStorage.getItem(EXPORT_FORM_KEY);
      if (raw) {
        const v = JSON.parse(raw);
        if (typeof v.name === "string" && v.name) setLastName(v.name);
        if (Array.isArray(v.projectIds)) setProjectIds(v.projectIds);
        if (v.scope === "approved" || v.scope === "reviewed" || v.scope === "seg_approved") setScope(v.scope);
        if (typeof v.includeSubmitted === "boolean") setIncludeSubmitted(v.includeSubmitted);
        if (typeof v.flatten === "boolean") setFlatten(v.flatten);
        if (Array.isArray(v.trackPriority) && v.trackPriority.length) setTrackPriority(v.trackPriority);
        if (typeof v.reduceFactor === "number" && v.reduceFactor > 0) setReduceFactor(v.reduceFactor);
      }
    } catch {
      // 存的东西坏了不该让弹窗打不开，退回默认名字就是了
    }
    setName(`ds_${dayjs().format("YYYYMMDD_HHmm")}`);
  }, [exportOpen, name]);

  // 这个名字已经有了：再导一次会原地覆盖那个目录。调试时这往往正是想要的，
  // 但「训练记录」里引用过它的话，那条记录指向的就不是当初训练用的数据了。
  // 所以不拦着，只说清楚。
  const nameExists = (datasets ?? []).some((d) => d.name === name.trim());

  // 导出前先预览：同一套挑法跑一遍、只算统计不落盘。弹窗里的选项一改，旧的预览就作废
  const [preview, setPreview] = useState<TrainDataset | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const exportBody = () => ({
    name: name.trim() || "preview",
    date_from: range ? range[0].format("YYYY-MM-DD") : null,
    date_to: range ? range[1].format("YYYY-MM-DD") : null,
    project_ids: projectIds,
    include_submitted: includeSubmitted,
    scope,
    flatten,
    track_priority: trackPriority,
    reduce_targets: activeTargets,
  });
  // 选项一改旧预览就作废，滑块也清掉：数据范围变了，原来拖的秒数对不上
  useEffect(() => {
    setPreview(null);
    setReduceTargets({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range?.[0]?.valueOf(), range?.[1]?.valueOf(), JSON.stringify(projectIds), includeSubmitted, scope, flatten, JSON.stringify(trackPriority), exportOpen]);
  // 真要减的那几类：滑块拖到比原来少的才送。原来有多少看减量前的树
  const origOf = useMemo(() => {
    const m: Record<string, number> = {};
    for (const n of preview?.label_tree_before ?? preview?.label_tree ?? []) m[n.label] = n.sec;
    return m;
  }, [preview]);
  const activeTargets = useMemo(
    () => Object.fromEntries(Object.entries(reduceTargets).filter(([k, v]) => origOf[k] != null && v < origOf[k] - 0.5)),
    [reduceTargets, origOf]
  );
  const doPreview = async () => {
    setPreviewing(true);
    try {
      setPreview(await exportDataset({ ...exportBody(), dry_run: true }));
    } finally {
      setPreviewing(false);
    }
  };

  const doExport = async () => {
    setExporting(true);
    try {
      const meta = await exportDataset({
        name: name.trim(),
        date_from: range ? range[0].format("YYYY-MM-DD") : null,
        date_to: range ? range[1].format("YYYY-MM-DD") : null,
        project_ids: projectIds,
        include_submitted: includeSubmitted,
        scope,
        flatten,
        track_priority: trackPriority,
        reduce_targets: activeTargets,
      });
      message.success(
        `已导出：${meta.n_tasks} 个任务 / ${meta.n_segments} 段 / ${meta.total_hours} 小时` +
          (meta.n_untouched_skipped ? `（跳过 ${meta.n_untouched_skipped} 条没人看过的 AI 片段）` : "")
      );
      try {
        localStorage.setItem(
          EXPORT_FORM_KEY,
          JSON.stringify({ name: name.trim(), projectIds, scope, includeSubmitted, flatten, trackPriority, reduceFactor })
        );
        // 「沿用上次」要指向刚导的这份，不然它还指着更早的那一份
        setLastName(name.trim());
        // 日期范围也在这儿存一份。**只在手动动选择器时存是不够的**：用着默认的
        // 「最近 30 天」直接导出的话什么都没存下，而那个默认值每天往后挪一天，
        // 下次打开看到的是另一个区间——看起来就像没记住
        saveRange(EXPORT_RANGE_KEY,
                  range ? [range[0].format("YYYY-MM-DD"), range[1].format("YYYY-MM-DD")] : null);
      } catch {
        // 存不下（隐私模式/满了）不影响导出本身
      }
      setExportOpen(false);
      qc.invalidateQueries({ queryKey: ["train-datasets"] });
    } finally {
      setExporting(false);
    }
  };

  const extraRows = useMemo(
    () => (datasets ?? []).filter((d) => extraDs.includes(d.name)),
    [datasets, extraDs]
  );

  // 训练时那张类别重映射表：用来写清"这一类最后会变成哪一类、会不会被丢掉"。
  // 拿不到（算法服务没起）也不挡提交，只是少一列说明
  const { data: remap } = useQuery({ queryKey: ["train-remap"], queryFn: trainRemap });

  // 这次要训的全部数据集（主 + 一起训的）按类别摊开。**要的是细类那一层**：
  // 人想归并的正是「抓挠-肩胸只有 1 段」这种，看大类看不出来
  const trainNames = useMemo(
    () => (trainFor ? [trainFor.name, ...extraDs] : []),
    [trainFor, extraDs]
  );
  const { data: trainStats } = useQuery({
    queryKey: ["ds-stats", "train", trainNames],
    queryFn: () => datasetStats(trainNames),
    enabled: trainNames.length > 0,
  });

  /** 这次数据里出现的类别，按时长从多到少。没有细类的大类就是它自己 */
  const trainCats = useMemo(() => {
    const out: TrainCat[] = [];
    for (const r of trainStats?.rows ?? []) {
      const kids = r.sub_labels ?? [];
      if (!kids.length) {
        out.push({ name: r.label, n: r.n_segments, sec: r.seconds, root: r.label, chain: [r.label], nShort: r.n_short });
        continue;
      }
      for (const k of kids) {
        // 「X（未细分）」是只标到大类那部分，映射时按大类名算
        const name = k.is_root_only ? r.label : k.label;
        out.push({ name, n: k.n_segments, sec: k.seconds, root: r.label, chain: k.chain ?? [r.label, name], nShort: k.n_short });
      }
    }
    return out.sort((a, b) => b.sec - a.sec);
  }, [trainStats]);

  // 归并表按大类分组：先看大类，点开再看细类。大类那一行的下拉一次设整组
  const trainTree = useMemo(() => {
    const groups = new Map<string, TrainCat[]>();
    for (const c of trainCats) groups.set(c.root, [...(groups.get(c.root) ?? []), c]);
    const rows: TrainRow[] = [];
    for (const [root, cats] of groups) {
      if (cats.length === 1 && cats[0].name === root) {
        rows.push({ ...cats[0], key: root });
        continue;
      }
      // 组内按链排：同一个上级的挨在一起（舔-前爪、舔-前左爪、舔-前右爪）
      const kids = [...cats].sort((a, b) => a.chain.join("/").localeCompare(b.chain.join("/")));
      rows.push({
        key: `group:${root}`, name: root, root, chain: [root], isGroup: true,
        n: cats.reduce((x, c) => x + c.n, 0), sec: cats.reduce((x, c) => x + c.sec, 0),
        children: kids.map((c) => ({ ...c, key: c.name })),
      });
    }
    return rows.sort((a, b) => b.sec - a.sec);
  }, [trainCats]);

  /** 太少的细类并进上一级：只动「自成一类」的那些（已经并到别处的是人定过的，不动）。
   *  往上找第一个"加起来够"的上级——舔-前左爪 太少就看 舔-前爪，还不够再看 舔。
   *  上级本身也是一行的话，跟着它走（它已经并进了别处就一起去） */
  const mergeSmall = () => {
    const tooSmall = (n: number, sec: number) => n < MIN_SEGMENTS || sec < 60;
    // 每个节点（含中间层）底下一共多少：一条链上的每一级都算一份
    const agg = new Map<string, { n: number; sec: number }>();
    for (const c of trainCats) {
      for (const node of c.chain) {
        const a = agg.get(node) ?? { n: 0, sec: 0 };
        agg.set(node, { n: a.n + c.n, sec: a.sec + c.sec });
      }
    }
    const next = { ...remapEdits };
    let changed = 0;
    for (const c of trainCats) {
      if (next[c.name] !== c.name || !tooSmall(c.n, c.sec) || c.chain.length < 2) continue;
      const ups = c.chain.slice(0, -1).reverse();
      const up = ups.find((u) => {
        const a = agg.get(u);
        return a && !tooSmall(a.n, a.sec);
      }) ?? ups[ups.length - 1];
      const target = (next[up] ?? "") || up;
      next[c.name] = target;
      changed += 1;
    }
    setRemapEdits(next);
    message[changed ? "success" : "info"](changed ? `${changed} 个细类并进了上一级` : "没有太少的细类要并");
  };

  /** 这一类最后算作哪个训练类别。**就是这张表说了算**——算法侧会按它生成
   *  这一次训练专用的重映射表，所以界面上看到什么，训出来就是什么。
   *  空 = 不参与训练（那些样本会被丢掉）。 */
  const finalOf = (name: string): string | null => remapEdits[name] || null;

  /** 这次训练最终会有哪几个类别。少于两个就没法训——分类器要有东西可比 */
  const trainTargets = useMemo(
    () => [...new Set(trainCats.map((c) => remapEdits[c.name]).filter(Boolean))] as string[],
    [trainCats, remapEdits]
  );
  // 短促动作补齐可选的类别：训练类别 + 归并前的原名（甩头/抖身 并进「活动」当负样本时也要补）。
  // 只列这次真的会进训练的（有归并目标的）
  const shortOptions = useMemo(
    () => [...new Set([...trainTargets, ...trainCats.filter((c) => remapEdits[c.name]).map((c) => c.name)])],
    [trainTargets, trainCats, remapEdits]
  );
  // 每个选项有几段比窗口短 / 一共几段：训练类别按归并进来的各行加起来
  const shortCount = (t: string) => {
    const rows = trainTargets.includes(t) ? trainCats.filter((c) => remapEdits[c.name] === t) : trainCats.filter((c) => c.name === t);
    return { short: rows.reduce((a, c) => a + (c.nShort ?? 0), 0), n: rows.reduce((a, c) => a + c.n, 0) };
  };
  const shortEffective = (shortLabels ?? trainTargets.filter((t) => shortCount(t).short > 0)).filter((t) => shortOptions.includes(t));
  // 细分训练可选的：这次数据里被并进别的类的那些（自成一类的本来就单独训）
  const fineOptions = trainCats.filter((c) => remapEdits[c.name] && remapEdits[c.name] !== c.name).map((c) => c.name);
  const fineEffective = (fineLabels ?? V2_DEFAULT_FINE).filter((n) => fineOptions.includes(n));

  // 类别查出来之后预填，按这个顺序：
  //   1. 上次训练时这个类别算作了什么（跨数据集记的习惯：舔-大腿内侧 → 舔）
  //   2. 默认那张 3 类表（行走/奔跑 → 活动）
  //   3. 细类跟着它的大类走：大类在表里就跟大类；不在表里就**并进大类自己**
  //      （舔-大腿内侧 → 舔）。以前这一步是留空 = 丢掉，于是几十行舔的细类要一行行手选
  // 人只需要改自己在意的那两三行
  useEffect(() => {
    if (!trainFor || !trainCats.length) return;
    const habits = loadRemapHabits();
    const table = remap?.table ?? {};
    const hasKids = new Set(trainCats.filter((c) => c.chain.length > 1).map((c) => c.root));
    setRemapEdits((prev) => {
      const next = { ...prev };
      let touched = false;
      for (const c of trainCats) {
        if (c.name in next) continue;             // 这份数据集上次提交时定过的不动
        let d: string;
        if (c.name in habits) d = habits[c.name];
        else d = table[c.name] ?? table[c.root] ?? (hasKids.has(c.root) ? (habits[c.root] || c.root) : "");
        if (d || c.name in habits) { next[c.name] = d; touched = true; }
      }
      return touched ? next : prev;
    });
  }, [trainFor, trainCats, remap]);

  /** 打开「提交训练」。上一次选的一起训练/归并不能留着——换了数据集那些
   *  类别名根本对不上，留着等于把上一份的设置悄悄套到这一份头上 */
  /**
   * 打开「提交训练」：**同一份数据集按上次提交时的那一套恢复**。
   *
   * 调试就是同一份数据反复训——改一个选项、看一眼结果、再改。每次都从头勾一遍
   * 轴数、合成数据、一起训练、十几行归并，光这个就比训练本身烦。
   *
   * 换了一份没训过的数据集：通用的那几个（模型、采样率、轴数、合成数据）沿用
   * 上一次的——人一般是一路按同一套设置在试；跟数据集绑定的（一起训练哪几份、
   * 归并表）清空，那些类别名换了数据集根本对不上，带过来等于悄悄套了一份错的。
   * 标签不记：它是给这一次起的名字。
   */
  const openTrain = (d: TrainDataset) => {
    const saved = loadTrainOpts();
    const mine = saved.byDataset[d.name];
    const base = mine ?? saved.last;
    if (base) {
      if (base.modelType) setModelType(base.modelType);
      if (base.sourceHz) setSourceHz(base.sourceHz);
      if (base.hz) setHz(base.hz);
      if (base.axes) setAxes(base.axes);
      if (typeof base.orientFree === "boolean") setOrientFree(base.orientFree);
      setShortLabels(base.shortLabels ?? null);
      if (typeof base.skipSyn === "boolean") setSkipSyn(base.skipSyn);
      setBalance(base.balance || "none");
      setWindowS(base.windowS ?? null);
      setStrideS(base.strideS ?? null);
      setLabelMode(base.labelMode ?? "majority");
      setModelParams(base.modelParams ?? {});
      setPipelineV2(base.pipelineV2 ?? true);
      setFineLabels(base.fineLabels ?? null);
      setClassScale(base.classScale ?? V2_DEFAULT_SCALE);
      setDropGravityLevel(base.dropGravityLevel ?? false);
      setStillMotionG(base.stillMotionG ?? null);
      if (typeof base.edgeSize === "boolean") setEdgeSize(base.edgeSize);
      setEdgeTrees(base.edgeTrees ?? null);
      setEdgeDepth(base.edgeDepth ?? null);
      setEdgeFilters(base.edgeFilters ?? "");
    }
    // 第一次用新版流程（没存过这一项）：把采样率 / 端侧规格摆到推荐值。存过的照存的来
    if (!base || base.pipelineV2 === undefined) {
      setPipelineV2(true);
      setFineLabels(null);
      setClassScale(V2_DEFAULT_SCALE);
      useV2Defaults();
    }
    // 一起训练的那几份：删掉了的数据集别再选着——选择框里会出现一个认不出的名字
    const alive = new Set((datasets ?? []).map((x) => x.name));
    setExtraDs(mine ? (mine.extraDs ?? []).filter((n) => alive.has(n) && n !== d.name) : []);
    setExtraHz(mine?.extraHz ?? {});
    setExtraExclude(mine?.extraExclude ?? {});
    // 归并表：恢复上次的；这次多出来的类别，下面那个 effect 按默认表补上
    // 空的不恢复：以前没设过的行也存成了 ""，恢复回来会挡住上面的预填（上级 / 习惯）。
    // 真选过「不参与」的，习惯表里记着，预填时还是空
    setRemapEdits(Object.fromEntries(Object.entries(mine?.remapEdits ?? {}).filter(([, v]) => v)));
    setTrainFor(d);
  };

  const doTrain = async () => {
    if (!trainFor) return;
    setSubmitting(true);
    try {
      const row = await submitTrain({
        dataset: {
          date: trainFor.name,
          export_json: trainFor.export_json,
          extra_datasets: extraRows.map((d) => ({
            date: d.name,
            export_json: d.export_json,
            // 各批次自己的采样率：老批次 16Hz、新的 50Hz，不分开报就会按错的
            // 采样率重采样
            source_hz: extraHz[d.name] ?? sourceHz,
            ...(pipelineV2 && extraExclude[d.name]?.length ? { exclude_classes: extraExclude[d.name] } : {}),
          })),
          // **整张表都送**，不只改过的那几行：算法侧按这张表生成这次训练专用的
          // 重映射配置，训练类别就是表里那些目标名。只送改动过的话，没动过的
          // 类别在那边就成了"表里没有"，反而会被丢掉
          label_remap: Object.fromEntries(
            trainCats.map((c) => [c.name, remapEdits[c.name] || ""]).filter(([, to]) => to)
          ),
          source_hz: sourceHz,
          hz,
          axes,
          channel_mode: orientFree ? "inv" : "tilt",
          rot_aug: orientFree ? 2 : 0,
          short_labels: shortEffective,
          edge_size: edgeSize,
          edge_trees: edgeSize && modelType !== "cnn" ? edgeTrees : null,
          edge_depth: edgeSize && modelType !== "cnn" ? edgeDepth : null,
          edge_filters: edgeSize && modelType === "cnn" ? parseFilters(edgeFilters) : null,
          skip_syn: skipSyn,
          balance: balance === "none" ? null : balance,
          window_s: windowS,
          stride_s: strideS,
          label_mode: labelMode === "center" ? "center" : null,
          model_params: modelType !== "cnn" && Object.values(modelParams).some((v) => v != null && v !== "") ? modelParams : null,
          clean: true,
          ...(pipelineV2
            ? { pipeline: "v2", fine_labels: fineEffective, class_scale: classScale, drop_gravity_level: dropGravityLevel,
                still_motion_g: stillMotionG, axes, channel_mode: "inv", rot_aug: 0,
                ...(autoTuneEnabled ? {
                  auto_tune: {
                    enabled: true,
                    hz_list: autoTuneHz.length ? autoTuneHz : [hz],
                    win_stride_list: (autoTuneWS.length ? autoTuneWS : [`${windowS ?? 4}:${strideS ?? 0.5}`])
                      .map((s) => s.split(":").map(Number) as [number, number]),
                    metric: autoTuneMetric,
                    folds: 3,
                    epochs: 20,
                  },
                } : {}) }
            : {}),
        },
        model_type: modelType,
        tag: tag.trim() || null,
      });
      // 记下这次每个类别算作了什么，下一份数据集里同名的类别直接照这个预填
      saveRemapHabits(Object.fromEntries(trainCats.filter((c) => c.name in remapEdits).map((c) => [c.name, remapEdits[c.name]])));
      saveTrainOpts(trainFor.name, {
        modelType, sourceHz, hz, axes, orientFree, shortLabels: shortLabels ?? undefined, edgeSize, skipSyn, extraDs, extraHz, extraExclude, edgeTrees, edgeDepth, edgeFilters, balance,
        windowS, strideS, labelMode, modelParams, pipelineV2, fineLabels, classScale, dropGravityLevel, stillMotionG,
        // 只存这次数据里真有的类别，别把历史上别的数据集的类别名越攒越多
        remapEdits: Object.fromEntries(trainCats.map((c) => [c.name, remapEdits[c.name] ?? ""])),
      });
      message.success("已提交训练，下面是实时日志（可以关掉，之后在「训练记录」里点「日志」再看）");
      setTrainFor(null);
      setLogFor(row.id);
      setTag("");
      qc.invalidateQueries({ queryKey: ["model-versions"] });
    } finally {
      setSubmitting(false);
    }
  };

  const metricsOf = (v: ModelVersion) => {
    if (!v.metrics) return null;
    try {
      return JSON.parse(v.metrics) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  /** 窗口 / 步长（秒）。新版记录存在 spec 里；老记录从 metrics 里取，都没有就 null */
  const windowOf = (v: ModelVersion): { win: number; stride: number } | null => {
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
    const sp = specOf(v);
    const m = metricsOf(v) ?? {};
    const win = num(sp.window_s) ?? num(m.window_s);
    const stride = num(sp.stride_s) ?? num(m.stride_s);
    return win != null && stride != null ? { win, stride } : null;
  };
  type Prf = { recall?: number | null; precision?: number | null; f1?: number | null };
  /** 窗口级的 P/R/F1 是 sklearn 的 precision/recall/f1-score；片段级的是按段算的 */
  const prfOfClass = (pc?: Record<string, Record<string, number>>): Prf | undefined => {
    const x = pc?.["抓挠"];
    return x ? { precision: x.precision, recall: x.recall, f1: x["f1-score"] } : undefined;
  };
  /** 抓挠按场地（佛山 / 影棚 / 合计），窗口级、片段宽松、事件级三套都给。
   *  只有 2026-11-23 之后新训的版本才有 per_site / scratch_events */
  const scratchSites = (v: ModelVersion) => {
    const m = metricsOf(v) ?? {};
    const ps = (m.per_site ?? {}) as Record<string, {
      name?: string;
      n_windows?: number;
      per_class?: Record<string, Record<string, number>>;
      scratch_segments?: Prf & { n_gt?: number; n_pred?: number };
      scratch_events?: Prf & { n_gt?: number; n_pred?: number; matched?: number };
    }>;
    const rows = Object.entries(ps).filter(([, r]) => r.scratch_segments || r.scratch_events || prfOfClass(r.per_class));
    if (!rows.length) return null;
    // 事件级：新版本存了 scratch_events；老版本（如 job58）只有 postprocess_segments 的 iou50
    const pe = (m.postprocess_segments as Record<string, {
      recall_iou50?: number; precision_iou50?: number; f1_iou50?: number; n_gt?: number; n_pred?: number;
    }> | undefined)?.["抓挠"];
    const totalEv = (m.scratch_events as Prf | undefined)
      ?? (pe ? { recall: pe.recall_iou50, precision: pe.precision_iou50, f1: pe.f1_iou50 } : undefined);
    return {
      rows,
      totalWin: prfOfClass(m.per_class as Record<string, Record<string, number>> | undefined),
      total: m.scratch_segments as Prf | undefined,
      totalEv,
    };
  };
  const prfText = (x?: number | null) => (x == null ? "-" : x.toFixed(3));
  /** 老记录的片段级只存了查全/查准，没有 F1：按定义补出来，别显示成 "-" */
  const f1OrCalc = (x: Prf) =>
    x.f1 ?? (x.recall != null && x.precision != null && x.recall + x.precision > 0
      ? (2 * x.recall * x.precision) / (x.recall + x.precision) : null);
  const prfLine = (tag: string, x?: Prf) =>
    x ? (
      <div style={{ paddingLeft: 10 }}>
        {tag}：查全 {prfText(x.recall)} / 查准 {prfText(x.precision)} / F1 {prfText(f1OrCalc(x))}
      </div>
    ) : null;
  /** 抓挠按场地对照表：可视化迷你色条 + 合计高亮，不再堆叠长纯文本 */
  const scratchSiteTip = (v: ModelVersion) => {
    const d = scratchSites(v);
    if (!d) return null;
    const scColor = (x?: number | null) =>
      x == null ? "#888" : x >= 0.8 ? "#52c41a" : x >= 0.6 ? "#faad14" : "#ff4d4f";
    const bar = (val?: number | null) => {
      const pct = val == null ? 0 : Math.max(0, Math.min(100, val * 100));
      return (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <span style={{ width: 38, height: 6, borderRadius: 3, background: "rgba(128,128,128,0.22)", overflow: "hidden", display: "inline-block" }}>
            <span style={{ display: "block", height: "100%", width: `${pct}%`, background: scColor(val), borderRadius: 3 }} />
          </span>
          <b style={{ color: scColor(val), fontVariantNumeric: "tabular-nums", minWidth: 32, textAlign: "right" }}>
            {val == null ? "-" : val.toFixed(2)}
          </b>
        </span>
      );
    };
    return (
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11, fontVariantNumeric: "tabular-nums" }}>
        <thead>
          <tr style={{ opacity: 0.65, borderBottom: "1px solid rgba(128,128,128,0.25)" }}>
            <th style={{ textAlign: "left", padding: "3px 4px" }}>场地</th>
            <th style={{ textAlign: "right", padding: "3px 4px" }}>窗口 F1</th>
            <th style={{ textAlign: "right", padding: "3px 4px" }}>片段 F1</th>
            <th style={{ textAlign: "right", padding: "3px 4px" }}>事件 F1</th>
            <th style={{ textAlign: "right", padding: "3px 4px" }}>标 / 报</th>
          </tr>
        </thead>
        <tbody>
          {d.rows.map(([k, r]) => {
            const w = prfOfClass(r.per_class);
            const s = r.scratch_segments;
            const sF1 = s ? f1OrCalc(s) : null;
            const eF1 = r.scratch_events?.f1 ?? null;
            return (
              <tr key={k} style={{ borderBottom: "1px solid rgba(128,128,128,0.12)" }}>
                <td style={{ padding: "4px 4px", fontWeight: 500, whiteSpace: "nowrap" }}>
                  {r.name ?? k}
                  {r.n_windows != null && <span style={{ opacity: 0.55, marginLeft: 4 }}>({(r.n_windows / 1000).toFixed(1)}k)</span>}
                </td>
                <td style={{ textAlign: "right", padding: "4px 4px" }} title={w ? `查全 ${prfText(w.recall)} / 查准 ${prfText(w.precision)}` : undefined}>
                  {bar(w?.f1)}
                </td>
                <td style={{ textAlign: "right", padding: "4px 4px" }} title={s ? `查全 ${prfText(s.recall)} / 查准 ${prfText(s.precision)}` : undefined}>
                  {bar(sF1)}
                </td>
                <td style={{ textAlign: "right", padding: "4px 4px" }} title={r.scratch_events ? `查全 ${prfText(r.scratch_events.recall)} / 查准 ${prfText(r.scratch_events.precision)}` : undefined}>
                  {bar(eF1)}
                </td>
                <td style={{ textAlign: "right", padding: "4px 4px", opacity: 0.75, whiteSpace: "nowrap" }}>
                  {s?.n_gt ?? "-"} / {s?.n_pred ?? "-"}
                </td>
              </tr>
            );
          })}
          <tr style={{ background: "rgba(128,128,128,0.10)", fontWeight: 600 }}>
            <td style={{ padding: "4px 4px" }}>合计</td>
            <td style={{ textAlign: "right", padding: "4px 4px" }} title={d.totalWin ? `查全 ${prfText(d.totalWin.recall)} / 查准 ${prfText(d.totalWin.precision)}` : undefined}>
              {bar(d.totalWin?.f1)}
            </td>
            <td style={{ textAlign: "right", padding: "4px 4px" }} title={d.total ? `查全 ${prfText(d.total.recall)} / 查准 ${prfText(d.total.precision)}` : undefined}>
              {bar(d.total ? f1OrCalc(d.total) : null)}
            </td>
            <td style={{ textAlign: "right", padding: "4px 4px" }} title={d.totalEv ? `查全 ${prfText(d.totalEv.recall)} / 查准 ${prfText(d.totalEv.precision)}` : undefined}>
              {bar(d.totalEv?.f1)}
            </td>
            <td style={{ textAlign: "right", padding: "4px 4px", opacity: 0.7 }}>—</td>
          </tr>
        </tbody>
      </table>
    );
  };
  /** 这一版的数据集参数（提交时存的那份 JSON） */
  const specOf = (v: ModelVersion): Record<string, unknown> => {
    try {
      return JSON.parse(v.dataset_spec) ?? {};
    } catch {
      return {};
    }
  };
  const modelsByDataset = useMemo(() => {
    const map = new Map<string, ModelVersion[]>();
    for (const v of versions ?? []) {
      if (v.status === "failed") continue;
      const sp = specOf(v);
      const names = new Set<string>();
      if (typeof sp.date === "string" && sp.date) names.add(sp.date);
      if (Array.isArray(sp.extra_datasets)) {
        for (const ex of sp.extra_datasets as { date?: string }[]) {
          if (ex && typeof ex.date === "string" && ex.date) names.add(ex.date);
        }
      }
      for (const nm of names) {
        const arr = map.get(nm) ?? [];
        arr.push(v);
        map.set(nm, arr);
      }
    }
    for (const arr of map.values()) arr.sort((a, b) => b.id - a.id);
    return map;
  }, [versions]);

  const DATASET_ZH_MAP: Record<string, string> = {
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
    pool_latest_20261120_165839: "历史快照·1120综合池",
    ds_old_0828: "早期影棚·0828",
    ds_old_0811_0827: "早期影棚·0811-0827",
    ds_old1_0714_0729: "早期影棚·0714-0729 (16Hz)",
    pub_vehkaoja2022: "公开·Vehkaoja犬行为(项圈)",
    pub_vehkaoja2022_back: "公开·Vehkaoja犬行为(背部)",
    pub_marcato2023: "公开·Marcato犬姿态(项圈)",
    pub_marcato2023_back: "公开·Marcato犬姿态(背部)",
    pub_marcato2023_chest: "公开·Marcato犬姿态(胸背)",
  };

  const datasetZhName = (name: string): string => {
    if (DATASET_ZH_MAP[name]) return DATASET_ZH_MAP[name];
    const parts: string[] = [];
    if (name.includes("_blw_")) parts.push("博朗旺");
    else if (name.includes("_sz_")) parts.push("深圳雷诺");
    else if (name.includes("_yp_")) parts.push("影棚");
    else if (name.startsWith("pub_")) parts.push("公开数据集");
    if (name.includes("small")) parts.push("小型犬");
    else if (name.includes("medlarge")) parts.push("中大型犬");
    else if (name.includes("core")) parts.push("核心主池");
    else if (name.includes("eat")) parts.push("进食负例");
    else if (name.includes("drink")) parts.push("饮水负例");
    else if (name.includes("chew")) parts.push("啃负例");
    else if (name.includes("lick")) parts.push("舔负例");
    else if (name.includes("shake")) parts.push("甩头抖身负例");
    return parts.join("·");
  };

  const datasetDisplayLabel = (x: TrainDataset): string => {
    const zh = datasetZhName(x.name);
    const head = zh ? `${zh}（${x.name}）` : x.name;
    return `${head} · ${x.n_segments}段 · ${x.total_hours}h`;
  };

  const datasetTagsOf = (d: TrainDataset): { label: string; color?: string }[] => {
    const out: { label: string; color?: string }[] = [];
    const n = d.name;
    const note = d.note ?? "";
    if (d.scope === "public" || d.public) {
      out.push({ label: "公开", color: "cyan" });
      return out;
    }
    if (d.archived || n.startsWith("ds_old") || n.startsWith("pool_latest_")) {
      out.push({ label: "历史归档", color: "gold" });
      if (n.startsWith("ds_old")) out.push({ label: "公司影棚", color: "purple" });
      else if (n.startsWith("pool_latest_")) out.push({ label: "全场地旧快照", color: "geekblue" });
      return out;
    }
    if (n.includes("_blw_") || note.includes("博朗旺")) out.push({ label: "狗场·佛山博朗旺", color: "geekblue" });
    else if (n.includes("_yp_") || note.includes("影棚")) out.push({ label: "公司影棚", color: "purple" });
    else if (n.includes("_sz_") || note.includes("深圳")) out.push({ label: "狗场·深圳雷诺", color: "cyan" });

    if (n.includes("_core_")) out.push({ label: "核心主集", color: "blue" });
    else if (n.includes("_small_") || note.includes("小型犬")) out.push({ label: "小型犬", color: "lime" });
    else if (n.includes("_medlarge_") || note.includes("中大型犬")) out.push({ label: "中大型犬", color: "gold" });
    else if (n.includes("_sz_")) out.push({ label: "全犬6只", color: "green" });

    if (n.includes("_drink_")) out.push({ label: "饮水负例", color: "blue" });
    else if (n.includes("_eat_")) { out.push({ label: "进食负例", color: "orange" }); out.push({ label: "限3h", color: "volcano" }); }
    else if (n.includes("_chew_")) out.push({ label: "啃咬负例", color: "red" });
    else if (n.includes("_lick_")) out.push({ label: "舔毛负例", color: "magenta" });
    else if (n.includes("_shake_")) out.push({ label: "甩头/蹭负例", color: "green" });
    return out;
  };

  const shortDateRange = (a?: string | null, b?: string | null) => {
    if (!a && !b) return "全部日期";
    const s1 = String(a || "").slice(0, 10);
    const s2 = String(b || "").slice(0, 10);
    if (s1 && s2 && s1 === s2) return s1.slice(5);
    if (s1 && s2 && s1.slice(0, 4) === s2.slice(0, 4)) return `${s1.slice(5)}~${s2.slice(5)}`;
    const fmt = (x: string) => (x.length >= 10 ? `${x.slice(2, 4)}/${x.slice(5)}` : x || "…");
    return `${fmt(s1)}~${fmt(s2)}`;
  };

  const wearBadgeOf = (d: TrainDataset) => {
    const pos = d.wear_position || (d.name.includes("_back") ? "背部" : d.name.includes("_chest") ? "胸部" : "颈部");
    const color = pos === "背部" ? "magenta" : pos === "胸部" ? "volcano" : "blue";
    return <Tag color={color} style={{ marginRight: 0 }}>佩戴:{pos}</Tag>;
  };

  const hzBadgeOf = (d: TrainDataset) => {
    const raw = d.sample_rate_hz ?? {};
    const entries = Object.entries(raw).filter(([, cnt]) => cnt > 0);
    if (!entries.length) return null;
    const toNom = (hz: number) => (hz >= 80 ? 100 : hz >= 40 ? 50 : hz >= 28 ? 31 : hz >= 20.5 ? 25 : hz > 0 ? 16 : 0);
    const nomMap = new Map<number, number>();
    for (const [k, cnt] of entries) {
      const hz = Number(k);
      if (!Number.isFinite(hz) || hz <= 0) continue;
      const nom = toNom(hz);
      nomMap.set(nom, (nomMap.get(nom) ?? 0) + cnt);
    }
    const noms = [...nomMap.entries()].sort((a, b) => b[0] - a[0]);
    if (!noms.length) return null;
    const detail = entries
      .sort((a, b) => Number(b[0]) - Number(a[0]))
      .map(([k, cnt]) => `${k}Hz: ${cnt} 任务`)
      .join("\n");
    if (noms.length === 1) {
      const hz = noms[0][0];
      const color = hz === 100 ? "cyan" : hz === 50 ? "green" : "blue";
      return (
        <Tooltip title={<span style={{ whiteSpace: "pre-line" }}>{`纯 ${hz}Hz 采样\n${detail}`}</span>}>
          <Tag color={color} style={{ marginLeft: 4, marginRight: 0 }}>{hz}Hz</Tag>
        </Tooltip>
      );
    }
    const label = `混合 ${noms.map(([h]) => h).join("/")}Hz`;
    return (
      <Tooltip title={<span style={{ whiteSpace: "pre-line" }}>{`混合采样率（按名义档位归类）\n${detail}`}</span>}>
        <Tag color="orange" style={{ marginLeft: 4, marginRight: 0 }}>{label}</Tag>
      </Tooltip>
    );
  };
  /** 「再训一版」：照这条记录的数据集和配置（模型、轴数、采样率、一起训的数据集、归并表、
   *  端侧尺寸……）打开训练弹窗，「方向无关」默认勾上。确认后提交，原来那版不动 */
  const retrainFrom = (v: ModelVersion) => {
    const sp = specOf(v);
    const ds = (datasets ?? []).find((d) => d.name === sp.date);
    if (!ds) {
      message.warning(`数据集「${String(sp.date ?? "-")}」已经不在了，没法照它再训`);
      return;
    }
    openTrain(ds);
    const num = (x: unknown) => (typeof x === "number" ? x : null);
    setModelType(v.model_type || "rf");
    if (num(sp.source_hz)) setSourceHz(num(sp.source_hz)!);
    if (num(sp.hz)) setHz(num(sp.hz)!);
    setAxes(num(sp.axes) ?? 6);
    setOrientFree(true);
    setEdgeSize(!!sp.edge_size);
    setEdgeTrees(num(sp.edge_trees));
    setEdgeDepth(num(sp.edge_depth));
    setEdgeFilters(Array.isArray(sp.edge_filters) ? (sp.edge_filters as number[]).join(",") : "");
    setSkipSyn(!!sp.skip_syn);
    setBalance(typeof sp.balance === "string" && sp.balance ? sp.balance : "none");
    setWindowS(num(sp.window_s));
    setStrideS(num(sp.stride_s));
    setLabelMode(sp.label_mode === "center" ? "center" : "majority");
    setModelParams((sp.model_params as ModelParams | undefined) ?? {});
    setPipelineV2(sp.pipeline === "v2");
    setFineLabels(Array.isArray(sp.fine_labels) ? (sp.fine_labels as string[]) : null);
    setClassScale((sp.class_scale as Record<string, number> | undefined) ?? V2_DEFAULT_SCALE);
    setDropGravityLevel(sp.drop_gravity_level === true);
    setStillMotionG(typeof sp.still_motion_g === "number" ? sp.still_motion_g : null);
    const alive = new Set((datasets ?? []).map((x) => x.name));
    const extras = ((sp.extra_datasets as { date: string; source_hz?: number | null; exclude_classes?: string[] }[] | undefined) ?? [])
      .filter((e) => alive.has(e.date) && e.date !== ds.name);
    setExtraDs(extras.map((e) => e.date));
    setExtraExclude(Object.fromEntries(extras.filter((e) => e.exclude_classes?.length).map((e) => [e.date, e.exclude_classes as string[]])));
    setExtraHz(Object.fromEntries(extras.filter((e) => e.source_hz).map((e) => [e.date, e.source_hz as number])));
    const remap = (sp.label_remap as Record<string, string> | undefined) ?? {};
    if (Object.keys(remap).length) setRemapEdits(remap);
    message.info(`已照训练记录 #${v.id} 的配置填好，「方向无关」已勾上，确认后提交`, 5);
  };
  /** 训练用了哪些数据集、每份是整份还是只挑了部分类别 */
  const datasetRows = (v: ModelVersion) => {
    const sp = specOf(v);
    const remap = (sp.label_remap as Record<string, string> | undefined) ?? {};
    const extras = (sp.extra_datasets as { date: string; source_hz?: number | null; exclude_classes?: string[] }[] | undefined) ?? [];
    const base = [
      { name: String(sp.date ?? "-"), sourceHz: null as number | null, excl: [] as string[] },
      ...extras.map((e) => ({ name: e.date, sourceHz: e.source_hz ?? null, excl: e.exclude_classes ?? [] })),
    ];
    return base.map((r) => {
      const d = (datasets ?? []).find((x) => x.name === r.name);
      // 这份数据集里、按归并表能落到模型类别上的样本（老数据集是粗标签）
      const coarse: Record<string, { n: number; sec: number }> = {};
      for (const [lab, n] of Object.entries(d?.labels ?? {})) {
        const c = remap[lab];
        if (!c) continue;
        coarse[c] = coarse[c] ?? { n: 0, sec: 0 };
        coarse[c].n += n;
        coarse[c].sec += d?.label_seconds?.[lab] ?? 0;
      }
      const kept = Object.entries(coarse).filter(([c]) => !r.excl.includes(c)).sort((a, b) => b[1].n - a[1].n);
      return { ...r, d, kept };
    });
  };
  /** 悬停「数据集」列：可视化堆叠占比条 + 每份数据集紧凑卡片，一眼看清数据来源与占比 */
  const usedDatasetsTip = (v: ModelVersion) => {
    const rows = datasetRows(v);
    const SCOPE: Record<string, { label: string; color: string }> = {
      approved: { label: "整份审完", color: "geekblue" },
      reviewed: { label: "人确认片段", color: "cyan" },
      seg_approved: { label: "片段审过", color: "blue" },
      pool: { label: "数据池", color: "green" },
    };
    const PALETTE = ["#4096ff", "#faad14", "#52c41a", "#b37feb", "#36cfc9", "#ff7a45", "#eb2f96"];
    const fmtN = (x: { n: number; sec: number }) =>
      `${x.n}段${x.sec >= 90 ? `/${(x.sec / 60).toFixed(1)}分` : x.sec ? `/${Math.round(x.sec)}秒` : ""}`;
    const enriched = rows.map((r, i) => {
      const used = r.excl.length === 0
        ? (r.d?.n_segments ?? 0)
        : r.kept.reduce((acc, [, x]) => acc + x.n, 0);
      return { ...r, used, color: PALETTE[i % PALETTE.length] };
    });
    const totalUsed = enriched.reduce((acc, r) => acc + r.used, 0);
    const shortDate = (s?: string | null) => (s ? s.replace(/^\d{4}-/, "") : "");
    return (
      <div style={{ width: 500, maxHeight: "64vh", overflowY: "auto", fontSize: 12, paddingRight: 4 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
          <span style={{ fontWeight: 600 }}>训练数据构成（{rows.length} 份）</span>
          <span style={{ fontSize: 11, opacity: 0.7 }}>
            实际采用 <b>{totalUsed.toLocaleString()}</b> 段
          </span>
        </div>
        {/* 顶部堆叠占比条 */}
        {totalUsed > 0 && (
          <div style={{ display: "flex", height: 9, borderRadius: 5, overflow: "hidden", gap: 2, marginBottom: 10, background: "rgba(128,128,128,0.18)" }}>
            {enriched.map((r, i) => {
              const pct = (r.used / totalUsed) * 100;
              if (pct <= 0) return null;
              return (
                <Tooltip key={`${r.name}-${i}`} title={`${r.name}：${r.used.toLocaleString()} 段（${pct.toFixed(1)}%）`}>
                  <div style={{ width: `${Math.max(1.5, pct)}%`, background: r.color, height: "100%" }} />
                </Tooltip>
              );
            })}
          </div>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {enriched.map((r, i) => {
            const pct = totalUsed > 0 ? (r.used / totalUsed) * 100 : 0;
            const sc = r.d?.scope ? SCOPE[r.d.scope] : undefined;
            return (
              <div
                key={`${r.name}-${i}`}
                style={{
                  padding: "6px 8px",
                  borderRadius: 6,
                  background: "rgba(128,128,128,0.08)",
                  borderLeft: `3px solid ${r.color}`,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <Space size={4} style={{ minWidth: 0 }}>
                    <b style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 230 }} title={r.name}>
                      {r.name}
                    </b>
                    {i === 0 && <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: "15px", paddingInline: 4 }}>主</Tag>}
                    {r.sourceHz != null && <Tag style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: "15px", paddingInline: 4 }}>{r.sourceHz}Hz</Tag>}
                  </Space>
                  <span style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", fontSize: 11 }}>
                    <b style={{ color: r.color }}>{r.used.toLocaleString()}</b> 段
                    {totalUsed > 0 && <span style={{ opacity: 0.6, marginLeft: 4 }}>({pct.toFixed(1)}%)</span>}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginTop: 4, flexWrap: "wrap" }}>
                  <Space size={4} wrap style={{ fontSize: 11 }}>
                    {sc && <Tag color={sc.color} style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: "15px" }}>{sc.label}</Tag>}
                    {r.d?.date_from && (
                      <span style={{ opacity: 0.65 }}>
                        {shortDate(r.d.date_from)} ~ {shortDate(r.d.date_to)}
                      </span>
                    )}
                    {r.d && <span style={{ opacity: 0.55 }}>· {r.d.n_tasks} 任务</span>}
                  </Space>
                  {r.excl.length === 0 ? (
                    <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: "15px" }}>
                      整份都用{r.kept.length ? ` · ${r.kept.length} 类` : ""}
                    </Tag>
                  ) : (
                    <Tooltip title={`排除：${r.excl.join("、")}`}>
                      <Tag color="orange" style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: "15px", cursor: "help" }}>
                        只用 {r.kept.length ? r.kept.map(([c, x]) => `${c} ${fmtN(x)}`).join("、") : "—"}
                      </Tag>
                    </Tooltip>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };
  /** 各折 F1 的悬停里只放数据集名单，详细用法看「数据集」列，避免提示框太高 */
  const datasetsBrief = (v: ModelVersion) => {
    const rows = datasetRows(v);
    return (
      <div style={{ fontSize: 12, lineHeight: 1.5, maxWidth: 430 }}>
        <div style={{ fontWeight: 600 }}>训练用了 {rows.length} 份数据集（用法见「数据集」列悬停）</div>
        {rows.map((r) => (
          <div key={r.name} style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {r.name}：{r.excl.length === 0 ? "整份" : `只用 ${r.kept.map(([c]) => c).join("、") || "—"}`}
          </div>
        ))}
      </div>
    );
  };
  /** 每类的 P/R/F1。训练脚本产出的 json 里叫 per_class，键是类别名 */
  const perClassOf = (v: ModelVersion) => {
    const pc = metricsOf(v)?.per_class as Record<string, Record<string, number>> | undefined;
    if (!pc) return [] as { cls: string; p: number; r: number; f1: number }[];
    return Object.entries(pc).map(([cls, m]) => ({
      cls, p: m.precision ?? 0, r: m.recall ?? 0, f1: m["f1-score"] ?? 0,
    }));
  };
  const f1Color = (f1: number) => (f1 >= 0.8 ? "green" : f1 >= 0.6 ? "gold" : "red");
  /** 新版流程的主数据集那一份（一般标得最干净）：列表默认看它，全部合在一起的放悬停 */
  const mainOf = (v: ModelVersion) => {
    const m = metricsOf(v);
    if (!m || m.pipeline !== "v2" || !m.main_dataset) return null;
    const d = (m.per_dataset as Record<string, { macro_f1: number; per_class?: Record<string, Record<string, number>> }> | undefined)?.[m.main_dataset as string];
    // 要有分数据集的各类指标才算（更新前训的新版记录没有，F1 和各类 F1 一起退回全部的，别一列一个口径）
    return d?.per_class ? { name: m.main_dataset as string, ...d } : null;
  };
  /** 列表上显示 / 排序用的 F1：新版流程看主数据集，老流程照旧 */
  const shownF1 = (v: ModelVersion) => mainOf(v)?.macro_f1 ?? f1Of(v);

  const f1Of = (v: ModelVersion) => {
    const m = metricsOf(v);
    if (!m) return null;
    const f1 = (m.f1_macro ?? m.macro_f1 ?? m.f1) as number | undefined;
    return typeof f1 === "number" ? f1 : null;
  };
  /** 导出到端侧之后才有：板上那份 C 在留出集上的成绩 */
  const edgeOf = (v: ModelVersion) => {
    const e = metricsOf(v)?.edge as EdgeMetrics | undefined;
    return e && typeof e.macro_f1 === "number" ? e : null;
  };
  const [exportingEdge, setExportingEdge] = useState<number | null>(null);
  const [downloadingEdge, setDownloadingEdge] = useState<number | null>(null);
  const [bundling, setBundling] = useState<number | null>(null);
  const [noteModal, setNoteModal] = useState<ModelVersion | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const saveNote = async () => {
    if (!noteModal) return;
    setSavingNote(true);
    try {
      await updateModelVersionNote(noteModal.id, noteDraft);
      message.success("备注已保存");
      setNoteModal(null);
      qc.invalidateQueries({ queryKey: ["model-versions"] });
    } catch (e: unknown) {
      message.error(e instanceof Error ? e.message : "保存备注失败");
    } finally {
      setSavingNote(false);
    }
  };
  const renderModelHoverTip = (v: ModelVersion) => {
    let spec: Record<string, unknown> = {};
    try { spec = JSON.parse(v.dataset_spec || "{}"); } catch { /* ignore */ }
    const m = metricsOf(v) as Record<string, unknown> | null;
    const edge = m?.edge as Record<string, unknown> | undefined;
    const fp = edge?.footprint as Record<string, unknown> | undefined;
    const flash = fp?.flash as Record<string, number> | undefined;
    const ram = fp?.ram as Record<string, number> | undefined;
    const inf = fp?.inference as Record<string, number | string> | undefined;
    const mp = (spec.model_params as Record<string, unknown> | undefined) || {};
    const hz = spec.hz ? `${spec.hz}Hz` : "";
    const axes = spec.axes ? `${spec.axes}轴` : "";
    const win = spec.window_s ? `窗${spec.window_s}s` : "";
    const stride = spec.stride_s ? `步长${spec.stride_s}s` : "";
    const arch = mp.filters ? `CNN [${Array.isArray(mp.filters) ? mp.filters.join(",") : mp.filters}] k=${mp.kernel_size ?? "?"}` : (v.model_type || "").toUpperCase();
    const gate = (m?.motion_gate || (v.model_type === "cnn" && spec.still_motion_g)) ? "有静止门控" : "无门控";
    const flashKb = flash?.total_without_golden ? `${(flash.total_without_golden / 1024).toFixed(1)}KB` : null;
    const modelKb = flash?.model ? `${(flash.model / 1024).toFixed(1)}KB` : null;
    const ramKb = ram?.total ? `${(ram.total / 1024).toFixed(1)}KB` : null;
    const macs = typeof inf?.macs_per_window === "number" ? `${(inf.macs_per_window / 1e3).toFixed(0)}K MACs` : null;
    const edgeF1 = typeof edge?.macro_f1 === "number" ? `端侧 Macro-F1 ${(edge.macro_f1 * 100).toFixed(1)}%` : null;
    const scratchF1 = typeof (edge?.per_class as Record<string, Record<string, number>> | undefined)?.["抓挠"]?.["f1-score"] === "number"
      ? `抓挠 F1 ${(((edge!.per_class as Record<string, Record<string, number>>)["抓挠"]["f1-score"]) * 100).toFixed(1)}%`
      : null;
    return (
      <div style={{ fontSize: 12, lineHeight: 1.6, maxWidth: 380 }}>
        {v.note && (
          <div style={{ marginBottom: 6, paddingBottom: 6, borderBottom: "1px solid rgba(255,255,255,0.2)", whiteSpace: "pre-wrap", color: "#fde68a", fontWeight: 500 }}>
            📝 {v.note}
          </div>
        )}
        <div><b>配置：</b>{[axes, hz, win, stride, arch, gate].filter(Boolean).join(" · ")}</div>
        {(flashKb || ramKb || macs) && (
          <div><b>端侧资源：</b>{[modelKb && `权重 ${modelKb}`, flashKb && `Flash ${flashKb}`, ramKb && `RAM ${ramKb}`, macs].filter(Boolean).join(" · ")}</div>
        )}
        {(edgeF1 || scratchF1) && (
          <div><b>端侧验证：</b>{[edgeF1, scratchF1].filter(Boolean).join(" · ")}</div>
        )}
        <div style={{ marginTop: 4, opacity: 0.75 }}>点击下方「备注」可随时编辑此条记录的说明</div>
      </div>
    );
  };
  const [bundleHistoryVer, setBundleHistoryVer] = useState<ModelVersion | null>(null);
  const [bundleHistoryList, setBundleHistoryList] = useState<EdgeBundleRecord[]>([]);
  const [bundleHistoryLoading, setBundleHistoryLoading] = useState(false);
  const [editingBundleNote, setEditingBundleNote] = useState<Record<string, string>>({});

  const openBundleHistory = async (v: ModelVersion) => {
    setBundleHistoryVer(v);
    setBundleHistoryLoading(true);
    try {
      const list = await listEdgeBundles(v.id);
      setBundleHistoryList(list || []);
      const notes: Record<string, string> = {};
      for (const item of list || []) notes[item.filename] = item.note || "";
      setEditingBundleNote(notes);
    } catch (e) {
      message.error(`读取历史导出记录失败：${String(e)}`);
    } finally {
      setBundleHistoryLoading(false);
    }
  };

  const edgeZipName = (v: ModelVersion, kind: EdgeBundleKind = "src") => {
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
    return `edge_${v.model_type || "rf"}_train${v.algo_job_id}_v${v.id}${kind === "lib" ? "_lib" : ""}_${stamp}.zip`;
  };
  /** 从模型测试页 localStorage 中读取该模型最近一次调优好的后处理参数，打包时自动带入固件 */
  const savedPostParamsFor = (v: ModelVersion) => {
    try {
      const raw = localStorage.getItem("smart-label:eval-thresh:last");
      if (!raw) return undefined;
      const map = (JSON.parse(raw)?.modelPostMap ?? {}) as Record<string, { confMin?: number; minDurSec?: number; mergeGapSec?: number }>;
      const tag = `train${v.algo_job_id}`;
      const hit = map[`${tag}::board`] ?? map[`${tag}::raw`] ?? map[`${tag}::viterbi`]
        ?? Object.entries(map).find(([k]) => k.startsWith(`${tag}::`))?.[1];
      if (!hit) return undefined;
      const out: { min_dur_s?: number; min_conf?: number; merge_gap_s?: number } = {};
      if (hit.minDurSec != null && hit.minDurSec > 0) out.min_dur_s = hit.minDurSec;
      if (hit.confMin != null && hit.confMin > 0) out.min_conf = hit.confMin;
      if (hit.mergeGapSec != null && hit.mergeGapSec > 0) out.merge_gap_s = hit.mergeGapSec;
      return Object.keys(out).length ? out : undefined;
    } catch {
      return undefined;
    }
  };
  /** 一键下载端侧包：还没导过端侧就先导（算端侧 F1、挂端侧服务），再打包下载 */
  const oneClickEdgeBundle = async (v: ModelVersion, kind: EdgeBundleKind) => {
    setDownloadingEdge(v.id);
    try {
      if (!edgeOf(v)) {
        message.info("这一版还没导出到端侧，先导出（几十秒到一两分钟），导完自动下载", 6);
        await exportModelEdge(v.id);
        qc.invalidateQueries({ queryKey: ["model-versions"] });
        qc.invalidateQueries({ queryKey: ["edge-models"] });
      }
      const pp = savedPostParamsFor(v);
      if (pp) {
        const desc = [
          pp.min_dur_s != null ? `时长≥${pp.min_dur_s}s` : null,
          pp.min_conf != null ? `置信≥${Math.round(pp.min_conf * 100)}%` : null,
          pp.merge_gap_s != null ? `合并≤${pp.merge_gap_s}s` : null,
        ].filter(Boolean).join(" / ");
        message.info(`已自动带入模型测试页调优参数（${desc}）编入固件包`, 5);
      }
      await downloadEdgeBundle(v.id, edgeZipName(v, kind), kind, pp);
    } finally {
      setDownloadingEdge(null);
    }
  };

  return (
    <div>
      {/* 说明收进问号，放在页签栏最右边，不占一整块地方 */}
      <Tabs
        activeKey={tab}
        onChange={(k) => {
          setTab(k);
          if (k === "runs") qc.invalidateQueries({ queryKey: ["edge-deliveries"] });
        }}
        tabBarExtraContent={
          <Tooltip overlayStyle={{ maxWidth: 460 }} title={<div><b>AI 辅助标注闭环</b><div style={{ marginTop: 4 }}>AI 预标注（稳定版）→ 人工在工作台确认/纠正片段、逐条处理「疑似片段」→ 这里把审核通过的标注导成数据集 → 提交训练 → 训练完「启用」，下一轮预标注就用新模型。</div></div>}>
          <QuestionCircleOutlined style={{ color: "#888", cursor: "help", fontSize: 15 }} />
        </Tooltip>
        }
        items={[
          {
            key: "catalog",
            label: "📊 模型选型总览",
            children: <ModelCatalogOverview />,
          },
          {
            key: "cmp",
            label: "模型对比",
            children: <ModelCompare initialMode={abMode ? "ab" : "human"} initialProjectId={abProject} />,
          },
          {
            key: "pool",
            label: "数据池",
            children: (
              <div>
                <div style={{ marginBottom: 12, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <Segmented
                    value={poolKind}
                    onChange={(v) => setPoolKind(v as "train" | "test")}
                    options={[
                      { value: "train", label: "🏋️ 训练数据池" },
                      { value: "test", label: "🧪 测试数据池" },
                    ]}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {poolKind === "train"
                      ? "高质量训练片段库：训练导出直接从这里抽样（自动隔离测试数据池）。"
                      : "测试窗口资产库：测试集核对过的窗口自动沉淀于此，新测试集免重审；可随时拨到训练数据池。"}
                  </Typography.Text>
                </div>
                {poolKind === "train" ? (
                  <DataPoolPanel onTrain={(ds) => openTrain(ds)} onOpen={(id, ms, item) => openTask(id, ms, item)} />
                ) : (
                  <TestPoolPanel />
                )}
              </div>
            ),
          },
          {
            key: "compare",
            label: "类别对比",
            children: <ClassCompare />,
          },
          {
            key: "eda",
            label: "🔬 物理特性 EDA",
            children: (
              <ClassPhysicsEda
                availableDatasets={(datasets ?? []).map((x) => x.name)}
                onOpenTask={(tid) => openTask(tid)}
              />
            ),
          },
          {
            key: "gate",
            label: "🎛️ 门控调试",
            children: (
              <PhysicsGateTuner
                onOpenTask={(tid, seekMs, item) => openTask(tid, seekMs, item)}
              />
            ),
          },
          {
            key: "ds",
            label: "训练数据集",
            children: (
              <>
                {(() => {
                  const sortedDatasets = [...(datasets ?? [])].sort((a, b) => {
                    const tier = (d: TrainDataset) =>
                      d.scope === "public" || !!d.public ? 2
                      : (d.archived || d.name.startsWith("ds_old") || d.name.startsWith("pool_latest_")) ? 1 : 0;
                    const ta = tier(a), tb = tier(b);
                    if (ta !== tb) return ta - tb;
                    if (ta === 2) return a.name.localeCompare(b.name);
                    return String(b.exported_at ?? "").localeCompare(String(a.exported_at ?? ""));
                  });
                  const hasDsFilter = dsFilterKind !== "all" || !!dsFilterSite || !!dsFilterSize || !!dsFilterWear || !!dsFilterHz || !!dsFilterKw.trim();
                  const filteredDatasets = sortedDatasets.filter((d) => {
                    const n = d.name;
                    const note = d.note ?? "";
                    const isPub = d.scope === "public" || !!d.public;
                    const isArch = !isPub && (!!d.archived || n.startsWith("ds_old") || n.startsWith("pool_latest_"));
                    const isHardNeg = !isPub && !isArch && (n.includes("_drink_") || n.includes("_eat_") || n.includes("_chew_") || n.includes("_lick_") || n.includes("_shake_"));
                    if (dsFilterKind === "active" && (isPub || isArch)) return false;
                    if (dsFilterKind === "hardneg" && !isHardNeg) return false;
                    if (dsFilterKind === "archived" && !isArch) return false;
                    if (dsFilterKind === "public" && !isPub) return false;

                    if (dsFilterSite) {
                      const tags = datasetTagsOf(d).map((t) => t.label);
                      if (!tags.includes(dsFilterSite)) return false;
                    }
                    if (dsFilterSize) {
                      const tags = datasetTagsOf(d).map((t) => t.label);
                      const isMedLarge = tags.includes("中大型犬") || (n.includes("_blw_") && !isPub);
                      const isSmall = tags.includes("小型犬");
                      if (dsFilterSize === "small" && !isSmall) return false;
                      if (dsFilterSize === "medlarge" && !isMedLarge) return false;
                    }
                    if (dsFilterWear) {
                      const pos = d.wear_position || (n.includes("_back") ? "背部" : n.includes("_chest") ? "胸部" : "颈部");
                      if (pos !== dsFilterWear) return false;
                    }
                    if (dsFilterHz) {
                      const keys = Object.keys(d.sample_rate_hz ?? {});
                      if (dsFilterHz === "50" && !(keys.length === 1 && keys[0] === "50")) return false;
                      if (dsFilterHz === "100" && !(keys.length === 1 && keys[0] === "100")) return false;
                      if (dsFilterHz === "mixed" && (keys.length === 1 && (keys[0] === "50" || keys[0] === "100"))) return false;
                    }
                    const kw = dsFilterKw.trim().toLowerCase();
                    if (kw && !`${n} ${note} ${d.public?.cite ?? ""}`.toLowerCase().includes(kw)) return false;
                    return true;
                  });
                  const dsTableEl = (
                    <>

                <Space style={{ marginBottom: 10 }} wrap>
                  <Button type="primary" onClick={() => setExportOpen(true)}>
                    导出新数据集
                  </Button>
                  <Button onClick={() => setStatsFor(pickedDs)} disabled={!datasets?.length}>
                    类别统计{pickedDs.length ? `（选中 ${pickedDs.length} 份）` : "（全部）"}
                  </Button>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    导出到 NAS 的 data_train/&lt;名字&gt;/。勾选几份可合并看类别统计。
                  </Typography.Text>
                </Space>
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 8,
                    marginBottom: 10,
                    padding: "8px 10px",
                    borderRadius: 6,
                    background: "rgba(255,255,255,0.025)",
                    border: "1px solid #2a2a2a",
                  }}
                >
                  <Segmented
                    size="small"
                    value={dsFilterKind}
                    onChange={(v) => setDsFilterKind(v as "all" | "active" | "hardneg" | "archived" | "public")}
                    options={[
                      { label: `全部 (${sortedDatasets.length})`, value: "all" },
                      { label: "自采新集", value: "active" },
                      { label: "负例专项", value: "hardneg" },
                      { label: "历史归档", value: "archived" },
                      { label: "公开数据集", value: "public" },
                    ]}
                  />
                  <Select
                    allowClear
                    size="small"
                    placeholder="按场地"
                    style={{ width: 145 }}
                    value={dsFilterSite ?? undefined}
                    onChange={(v) => setDsFilterSite(v ?? null)}
                    options={[
                      { value: "狗场·佛山博朗旺", label: "狗场·佛山博朗旺" },
                      { value: "狗场·深圳雷诺", label: "狗场·深圳雷诺" },
                      { value: "公司影棚", label: "公司影棚" },
                    ]}
                  />
                  <Select
                    allowClear
                    size="small"
                    placeholder="按体型"
                    style={{ width: 110 }}
                    value={dsFilterSize ?? undefined}
                    onChange={(v) => setDsFilterSize(v ?? null)}
                    options={[
                      { value: "small", label: "小型犬" },
                      { value: "medlarge", label: "中大型犬" },
                    ]}
                  />
                  <Select
                    allowClear
                    size="small"
                    placeholder="按佩戴"
                    style={{ width: 100 }}
                    value={dsFilterWear ?? undefined}
                    onChange={(v) => setDsFilterWear(v ?? null)}
                    options={[
                      { value: "颈部", label: "佩戴:颈部" },
                      { value: "背部", label: "佩戴:背部" },
                      { value: "胸部", label: "佩戴:胸部" },
                    ]}
                  />
                  <Select
                    allowClear
                    size="small"
                    placeholder="采样率"
                    style={{ width: 105 }}
                    value={dsFilterHz ?? undefined}
                    onChange={(v) => setDsFilterHz(v ?? null)}
                    options={[
                      { value: "50", label: "纯 50Hz" },
                      { value: "100", label: "100Hz" },
                      { value: "mixed", label: "混合/16Hz" },
                    ]}
                  />
                  <Input
                    allowClear
                    size="small"
                    placeholder="搜名字 / 狗名 / 备注"
                    style={{ width: 170 }}
                    value={dsFilterKw}
                    onChange={(e) => setDsFilterKw(e.target.value)}
                  />
                  {hasDsFilter && (
                    <>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        命中 {filteredDatasets.length} / {sortedDatasets.length}
                      </Typography.Text>
                      <Button
                        size="small"
                        type="link"
                        style={{ padding: "0 4px" }}
                        onClick={() => {
                          setDsFilterKind("all");
                          setDsFilterSite(null);
                          setDsFilterSize(null);
                          setDsFilterWear(null);
                          setDsFilterHz(null);
                          setDsFilterKw("");
                        }}
                      >
                        重置
                      </Button>
                    </>
                  )}
                </div>
                <Table
                  rowKey="name"
                  size="small"
                  loading={loadingDs}
                  dataSource={filteredDatasets}
                  pagination={false}
                  rowSelection={{
                    selectedRowKeys: pickedDs,
                    onChange: (keys) => setPickedDs(keys as string[]),
                  }}
                  // x 给一个下限而不是 max-content。max-content 会让表格按内容无限
                  // 撑宽，类别标签一多就把「导出时间/操作」挤到屏幕外，只能横向滚——
                  // 而那两列是每行都要用的。给定宽度之后，剩下的空间归「各类别段数」，
                  // 它自己换行。
                  //
                  // 1430 = 其它列固定宽度合计 1050 + 留给标签列的 380。
                  // 这个下限不能只比 1050 多一点：那样窄屏下标签列只剩几十像素，
                  // 十几个标签会挤成一条竖着的细柱，比横向滚动还难看。
                  scroll={{ x: 1430 }}
                  columns={[
                    {
                      title: "数据集",
                      dataIndex: "name",
                      width: 240,
                      render: (n: string, d: TrainDataset) => {
                        const tags = datasetTagsOf(d);
                        const content = (
                          <div style={{ lineHeight: 1.35 }}>
                            <div style={{ fontWeight: 600, color: "#f0f0f0" }}>{n}</div>
                            {tags.length > 0 && (
                              <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
                                {tags.map((t) => (
                                  <Tag
                                    key={t.label}
                                    color={t.color}
                                    style={{ margin: 0, fontSize: 11, lineHeight: "17px", padding: "0 5px" }}
                                  >
                                    {t.label}
                                  </Tag>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                        return d.note ? <Tooltip title={d.note}>{content}</Tooltip> : content;
                      },
                    },
                    {
                      title: "范围 / 来源",
                      width: 220,
                      render: (_, d: TrainDataset) => {
                        if (d.scope === "public" || d.public) {
                          const pub = d.public ?? {};
                          const hzKeys = Object.keys(d.sample_rate_hz ?? {});
                          const hzText = hzKeys.length ? `${hzKeys.join("/")}Hz` : "";
                          const hasScratch = Object.keys(d.labels ?? {}).some((k) => k.includes("抓挠"));
                          const shortCite = (pub.cite ?? "").split(";")[0].split(",")[0].trim();
                          const tip = [
                            pub.cite && `论文：${pub.cite}`,
                            pub.note && `说明：${pub.note}`,
                            pub.license && `协议：${pub.license}`,
                            pub.source && `来源：${pub.source}`,
                          ].filter(Boolean).join("\n");
                          return (
                            <Tooltip title={<span style={{ whiteSpace: "pre-line" }}>{tip || "外部公开数据集"}</span>}>
                              <div style={{ lineHeight: 1.4 }}>
                                <div>
                                  <Tag color="geekblue" style={{ marginRight: 4 }}>{shortCite || "公开"}</Tag>
                                  {wearBadgeOf(d)}
                                  {pub.n_dogs != null && <Tag color="purple" style={{ marginLeft: 4, marginRight: 4 }}>{pub.n_dogs}只狗</Tag>}
                                  {hzText && <Tag color="cyan" style={{ marginRight: 4 }}>{hzText}</Tag>}
                                  {!hasScratch && <Tag color="orange" style={{ marginRight: 0 }}>无抓挠</Tag>}
                                </div>
                                {pub.note && (
                                  <div style={{ fontSize: 11, color: "#8c8c8c", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 255 }}>
                                    {pub.note}
                                  </div>
                                )}
                              </div>
                            </Tooltip>
                          );
                        }
                        return (
                          <div style={{ lineHeight: 1.35 }}>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                              {wearBadgeOf(d)}
                              {hzBadgeOf(d)}
                              {d.include_submitted && <Tag color="orange" style={{ margin: 0 }}>含待审核</Tag>}
                              {d.scope === "reviewed" && (
                                <Tooltip title="按片段取的：只包含人确认过/改过/人工加的片段，没人看过的 AI 片段没有导出">
                                  <Tag color="blue" style={{ margin: 0 }}>按片段</Tag>
                                </Tooltip>
                              )}
                              {d.scope === "pool" && (
                                <Tooltip title="从数据池挑出来的：审核通过 + 手动认可的片段">
                                  <Tag color="gold" style={{ margin: 0 }}>★ 数据池</Tag>
                                </Tooltip>
                              )}
                              {d.scope === "seg_approved" && (
                                <Tooltip title="只包含片段审核里逐条通过的片段">
                                  <Tag color="gold" style={{ margin: 0 }}>★ 审核通过</Tag>
                                </Tooltip>
                              )}
                            </div>
                            <Tooltip title={`${d.date_from || "不限"} ~ ${d.date_to || "不限"}`}>
                              <div style={{ fontSize: 11, color: "#999", marginTop: 3, whiteSpace: "nowrap" }}>
                                {shortDateRange(d.date_from, d.date_to)}
                              </div>
                            </Tooltip>
                          </div>
                        );
                      },
                    },
                    { title: "任务", dataIndex: "n_tasks", width: 80 },
                    { title: "片段", dataIndex: "n_segments", width: 90 },
                    { title: "时长(小时)", dataIndex: "total_hours", width: 100 },
                    {
                      title: "各类别段数",
                      // 不给 width：让它吃掉其它列分完之后剩下的宽度。
                      // 默认按一级大类合并汇总，保持每行清爽；有细类时可点「展开细分」查看全部。
                      render: (_, d: TrainDataset) => {
                        const raw = Object.entries(d.labels ?? {}).sort((a, b) => b[1] - a[1]);
                        const grouped = new Map<string, { total: number; subs: [string, number][] }>();
                        for (const [k, v] of raw) {
                          const root = k.includes("-") ? k.split("-")[0] : k;
                          const g = grouped.get(root) ?? { total: 0, subs: [] };
                          g.total += v;
                          g.subs.push([k, v]);
                          grouped.set(root, g);
                        }
                        const roots = [...grouped.entries()].sort((a, b) => b[1].total - a[1].total);
                        const hasSub = raw.length > roots.length;
                        const open = !!expandedLabelDs[d.name];
                        const toggle = () => setExpandedLabelDs((prev) => ({ ...prev, [d.name]: !prev[d.name] }));
                        return (
                          <Space size={4} wrap>
                            {open
                              ? raw.map(([k, v]) => (
                                  <Tag key={k} color={labelColor(k)} style={{ marginRight: 0 }}>{k} {v}</Tag>
                                ))
                              : roots.map(([root, g]) => {
                                  const tag = (
                                    <Tag key={root} color={labelColor(root)} style={{ marginRight: 0 }}>
                                      {root} {g.total}
                                    </Tag>
                                  );
                                  if (g.subs.length <= 1) return tag;
                                  return (
                                    <Tooltip
                                      key={root}
                                      title={
                                        <span style={{ whiteSpace: "pre-line" }}>
                                          {g.subs.map(([sk, sv]) => `${sk}: ${sv}`).join("\n")}
                                        </span>
                                      }
                                    >
                                      {tag}
                                    </Tooltip>
                                  );
                                })}
                            {hasSub && (
                              <Button
                                type="link"
                                size="small"
                                onClick={toggle}
                                style={{ padding: "0 4px", height: 22, fontSize: 12 }}
                              >
                                {open ? "收起" : `展开细分 (${raw.length})`}
                              </Button>
                            )}
                          </Space>
                        );
                      },
                    },
                    {
                      title: "已训模型",
                      width: 180,
                      render: (_, d: TrainDataset) => {
                        const ms = modelsByDataset.get(d.name) ?? [];
                        if (!ms.length) return <span style={{ color: "#666", fontSize: 12 }}>未训练</span>;
                        const shown = ms.slice(0, 4);
                        const rest = ms.slice(4);
                        const listedCnt = ms.filter((v) => v.listed).length;
                        const archShort = (t: string) => (t === "cnn" || t === "cnn1d" ? "CNN" : t === "rf" ? "RF" : t.toUpperCase());
                        const renderModelCard = (v: ModelVersion) => {
                          const isListed = !!v.listed;
                          const isDone = v.status === "done";
                          const accent = isListed ? "#4096ff" : isDone ? "#9254de" : "#faad14";
                          const bg = isListed
                            ? "rgba(22, 119, 255, 0.14)"
                            : isDone
                              ? "rgba(114, 46, 209, 0.14)"
                              : "rgba(250, 173, 20, 0.12)";
                          const pillBg = isListed ? "#1677ff" : isDone ? "#722ed1" : "#d48806";
                          const pillText = isListed ? "已启用" : isDone ? archShort(v.model_type) : v.status;
                          const f1 = shownF1(v);
                          const shortTime = (v.created_at || "").slice(5, 16).replace("T", " ");
                          return (
                            <div
                              key={v.id}
                              onClick={() => setTab("runs")}
                              style={{
                                borderRadius: 8,
                                padding: "8px 10px",
                                background: bg,
                                borderLeft: `3px solid ${accent}`,
                                cursor: "pointer",
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                  <span
                                    style={{
                                      background: pillBg,
                                      color: "#fff",
                                      fontSize: 11,
                                      fontWeight: 600,
                                      padding: "1px 6px",
                                      borderRadius: 4,
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {pillText}
                                  </span>
                                  <span style={{ color: "#f5f5f5", fontWeight: 700, fontSize: 13 }}>
                                    训练 #{v.id}
                                  </span>
                                  {isListed && (
                                    <span style={{ color: "#91caff", fontSize: 11, fontWeight: 500 }}>
                                      {archShort(v.model_type)}
                                    </span>
                                  )}
                                </div>
                                <span style={{ color: "#8c8c8c", fontSize: 11, whiteSpace: "nowrap" }}>
                                  {shortTime}
                                </span>
                              </div>
                              {(f1 != null || v.model_version) && (
                                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4, fontSize: 12, flexWrap: "wrap" }}>
                                  {f1 != null && (
                                    <span style={{ color: isListed ? "#69b1ff" : "#b37feb", fontWeight: 600 }}>
                                      Macro-F1 {(f1 * 100).toFixed(1)}%
                                    </span>
                                  )}
                                  {v.model_version && (
                                    <span style={{ color: "#999", fontSize: 11 }}>
                                      {v.model_version}
                                    </span>
                                  )}
                                </div>
                              )}
                              {v.note && (
                                <div
                                  title={v.note}
                                  style={{
                                    color: "#bfbfbf",
                                    fontSize: 12,
                                    lineHeight: 1.45,
                                    marginTop: 4,
                                    display: "-webkit-box",
                                    WebkitLineClamp: 2,
                                    WebkitBoxOrient: "vertical",
                                    overflow: "hidden",
                                  }}
                                >
                                  {v.note}
                                </div>
                              )}
                            </div>
                          );
                        };
                        const allModelsPopover = (
                          <div style={{ width: 390 }}>
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                paddingBottom: 8,
                                marginBottom: 8,
                                borderBottom: "1px solid #303030",
                              }}
                            >
                              <span style={{ color: "#f0f0f0", fontWeight: 600, fontSize: 13 }}>
                                🤖 关联训练模型
                              </span>
                              <span style={{ color: "#999", fontSize: 12 }}>
                                共 {ms.length} 个{listedCnt > 0 ? ` · ${listedCnt} 已启用` : ""}
                              </span>
                            </div>
                            <div
                              style={{
                                maxHeight: 420,
                                overflowY: "auto",
                                paddingRight: 4,
                                display: "flex",
                                flexDirection: "column",
                                gap: 8,
                              }}
                            >
                              {ms.map(renderModelCard)}
                            </div>
                          </div>
                        );
                        return (
                          <Space size={4} wrap>
                            {shown.map((v) => {
                              const color = v.listed ? "blue" : v.status === "done" ? "purple" : "gold";
                              return (
                                <Popover
                                  key={v.id}
                                  placement="left"
                                  overlayInnerStyle={{ padding: "10px 12px" }}
                                  content={<div style={{ width: 350 }}>{renderModelCard(v)}</div>}
                                >
                                  <Tag
                                    color={color}
                                    style={{ marginRight: 0, cursor: "pointer" }}
                                    onClick={() => setTab("runs")}
                                  >
                                    #{v.id} {archShort(v.model_type)}
                                  </Tag>
                                </Popover>
                              );
                            })}
                            {rest.length > 0 && (
                              <Popover
                                trigger={["hover", "click"]}
                                placement="left"
                                overlayInnerStyle={{ padding: "10px 12px" }}
                                content={allModelsPopover}
                              >
                                <Tag color="geekblue" style={{ marginRight: 0, cursor: "pointer" }}>
                                  +{rest.length} 全部
                                </Tag>
                              </Popover>
                            )}
                          </Space>
                        );
                      },
                    },
                    {
                      title: "导出时间",
                      dataIndex: "exported_at",
                      width: 105,
                      render: (v: string) => v ? (
                        <Tooltip title={v}>
                          <span style={{ fontSize: 12, color: "#aaa", whiteSpace: "nowrap" }}>{v.slice(5, 16)}</span>
                        </Tooltip>
                      ) : "-",
                    },
                    {
                      title: "操作",
                      width: 200,
                      render: (_, d: TrainDataset) => (
                        <Space size={0}>
                          <Button
                            size="small"
                            type="link"
                            onClick={() => openDsDetail(d)}
                          >
                            {activeDs?.name === d.name ? "收起" : "详情"}
                          </Button>
                          <Button size="small" type="link" onClick={() => openTrain(d)}>
                            用它训练
                          </Button>
                          <Popconfirm
                            title={`删除数据集「${d.name}」？`}
                            description="删的是 NAS 上这份导出；已经用它训过的模型和训练记录都不受影响"
                            okButtonProps={{ danger: true }}
                            onConfirm={async () => {
                              await deleteDataset(d.name);
                              message.success("已删除");
                              qc.invalidateQueries({ queryKey: ["train-datasets"] });
                            }}
                          >
                            <Button size="small" type="link" danger>
                              删除
                            </Button>
                          </Popconfirm>
                        </Space>
                      ),
                    },
                  ]}
                />
                    </>
                  );
                  if (!activeDs) return dsTableEl;
                  const activeModels = modelsByDataset.get(activeDs.name) ?? [];
                  const nChecked = dsSegs?.n_checked ?? (dsSegs?.rows ?? []).filter((r) => r.checked).length;
                  const archShort = (t: string) => (t === "cnn" || t === "cnn1d" ? "CNN" : t === "rf" ? "RF" : t.toUpperCase());
                  return (
                    <Space direction="vertical" style={{ width: "100%" }} size={12}>
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          padding: "10px 14px",
                          borderRadius: 8,
                          background: "rgba(255,255,255,0.03)",
                          border: "1px solid #303030",
                        }}
                      >
                        <Space wrap size={[8, 6]}>
                          <Button size="small" onClick={() => setDsDetail(null)}>
                            ← 全部数据集 ({sortedDatasets.length})
                          </Button>
                          <Select
                            showSearch
                            optionFilterProp="label"
                            popupMatchSelectWidth={false}
                            size="small"
                            style={{ minWidth: 360 }}
                            value={activeDs.name}
                            onChange={(nm) => {
                              const found = sortedDatasets.find((x) => x.name === nm);
                              if (found) openDsDetail(found);
                            }}
                            options={sortedDatasets.map((x) => ({
                              value: x.name,
                              label: datasetDisplayLabel(x),
                            }))}
                          />
                          {datasetTagsOf(activeDs).map((t) => (
                            <Tag key={t.label} color={t.color} style={{ margin: 0 }}>{t.label}</Tag>
                          ))}
                          {wearBadgeOf(activeDs)}
                          {hzBadgeOf(activeDs)}
                        </Space>
                        <Space wrap size={6}>
                          <Button size="small" type="primary" onClick={() => openTrain(activeDs)}>
                            用它训练
                          </Button>
                          <Button size="small" onClick={() => setStatsFor([activeDs.name])}>
                            按时长看
                          </Button>
                          <Button size="small" onClick={() => setDsDetail(null)}>
                            收起详情
                          </Button>
                        </Space>
                      </div>

                      <Space wrap size={[12, 4]} style={{ fontSize: 12, paddingLeft: 2 }}>
                        <Typography.Text type="secondary">
                          {activeDs.n_tasks} 任务 / {activeDs.n_segments} 段 / {activeDs.total_hours} 小时
                        </Typography.Text>
                        <Tag color={nChecked > 0 ? "green" : "default"} style={{ margin: 0 }}>
                          已抽检 {nChecked} / {dsSegs?.total ?? activeDs.n_segments}
                        </Tag>
                        {(activeDs.n_label_conflicts ?? 0) > 0 && (
                          <Tag
                            color="red"
                            style={{ margin: 0, cursor: "pointer" }}
                            onClick={() => setDsDetailTab("health")}
                          >
                            类别冲突 {activeDs.n_label_conflicts} 处（点此去修）
                          </Tag>
                        )}
                        {(activeDs.n_dirty ?? 0) > 0 && (
                          <Tooltip title="自动检出的超长抓挠（≥25s / ≥60s）、超长甩头（≥10s）或超短碎片（<0.5s），点此一键筛选核对">
                            <Tag
                              color={(activeDs.n_dirty_severe ?? 0) > 0 ? "red" : "orange"}
                              style={{ margin: 0, cursor: "pointer" }}
                              onClick={() => { setDsDetailTab("segments"); setSegDirtyOnly(true); setSegGroupByTask(false); }}
                            >
                              ⚠ 疑似脏数据 {activeDs.n_dirty} 段{(activeDs.n_dirty_severe ?? 0) > 0 ? `（极可疑 ${activeDs.n_dirty_severe}）` : ""}
                            </Tag>
                          </Tooltip>
                        )}
                        {(activeDs.missing_excluded_min ?? 0) > 0 && (
                          <Tag color="orange" style={{ margin: 0 }}>
                            掉数据挖掉 {activeDs.missing_excluded_min} 分钟
                          </Tag>
                        )}
                        {activeDs.note && <Typography.Text type="secondary">{activeDs.note}</Typography.Text>}
                      </Space>

                      <Collapse
                        size="small"
                        items={[
                          {
                            key: "all-ds",
                            label: `全部训练数据集（${sortedDatasets.length}）`,
                            children: dsTableEl,
                          },
                        ]}
                      />

                      <Tabs
                        activeKey={dsDetailTab}
                        onChange={(k) => setDsDetailTab(k as "segments" | "health" | "models")}
                        items={[
                          {
                            key: "segments",
                            label: `片段抽检 / 调整 (${dsSegs?.total ?? activeDs.n_segments})`,
                            children: (
                              <Space direction="vertical" style={{ width: "100%" }} size={8}>
                                {dsSegs?.truncated && (
                                  <Alert
                                    type="info"
                                    showIcon
                                    message={`片段总数 ${dsSegs.total} 条，当前已加载前 ${dsSegs.rows.length} 条用于抽检与调整。`}
                                  />
                                )}
                                <Space size={4} wrap style={{ display: "flex" }}>
                                  <Tag.CheckableTag checked={segLabel == null} onChange={() => setSegLabel(null)}>
                                    全部类别
                                  </Tag.CheckableTag>
                                  {Object.keys(activeDs.labels).map((k) => (
                                    <Tag.CheckableTag key={k} checked={segLabel === k} onChange={() => setSegLabel(k)}>
                                      {labelColor(k) && (
                                        <span
                                          style={{
                                            display: "inline-block", width: 8, height: 8, borderRadius: 2,
                                            background: labelColor(k), marginRight: 5, verticalAlign: "middle",
                                          }}
                                        />
                                      )}
                                      {k} {activeDs.labels[k]}
                                    </Tag.CheckableTag>
                                  ))}
                                </Space>

                                <Space size={8} wrap>
                                  {segSiteOptions.length > 0 && (
                                    <Select
                                      allowClear
                                      size="small"
                                      placeholder="按场地筛选"
                                      style={{ width: 150 }}
                                      value={segSite ?? undefined}
                                      onChange={(v) => setSegSite(v ?? null)}
                                      options={segSiteOptions.map((s) => ({ value: s, label: s }))}
                                    />
                                  )}
                                  {segDogOptions.length > 0 && (
                                    <Select
                                      allowClear
                                      showSearch
                                      size="small"
                                      placeholder="按狗筛选"
                                      style={{ width: 130 }}
                                      value={segDog ?? undefined}
                                      onChange={(v) => setSegDog(v ?? null)}
                                      options={segDogOptions.map((g) => ({ value: g, label: g }))}
                                    />
                                  )}
                                  <DatePicker.RangePicker
                                    size="small"
                                    allowClear
                                    placeholder={["开始日期", "结束日期"]}
                                    style={{ width: 210 }}
                                    value={segDateRange}
                                    onChange={(v) => setSegDateRange(v)}
                                  />
                                  <Segmented
                                    size="small"
                                    value={segChecked}
                                    onChange={(v) => setSegChecked(v as "all" | "yes" | "no")}
                                    options={[
                                      { label: `全部 ${dsSegs?.rows.length ?? 0}`, value: "all" },
                                      { label: `未抽检 ${(dsSegs?.rows.length ?? 0) - nChecked}`, value: "no" },
                                      { label: `已抽检 ${nChecked}`, value: "yes" },
                                    ]}
                                  />
                                  <Checkbox checked={segGroupByTask} onChange={(e) => setSegGroupByTask(e.target.checked)}>
                                    按任务合并同类
                                  </Checkbox>
                                  <Checkbox checked={segShortOnly} onChange={(e) => setSegShortOnly(e.target.checked)}>
                                    只看 &lt;2s 极短片段
                                  </Checkbox>
                                  <Checkbox
                                    checked={segDirtyOnly}
                                    onChange={(e) => {
                                      setSegDirtyOnly(e.target.checked);
                                      if (e.target.checked) setSegGroupByTask(false);
                                    }}
                                  >
                                    <span style={{ color: (dsSegs?.rows.filter((r) => r.dirty_reason).length ?? 0) > 0 ? "#fa8c16" : undefined, fontWeight: 500 }}>
                                      ⚠ 只看疑似脏数据 ({dsSegs?.rows.filter((r) => r.dirty_reason).length ?? 0})
                                    </span>
                                  </Checkbox>
                                  <Divider type="vertical" />
                                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>数据池：</Typography.Text>
                                  <Tag.CheckableTag checked={segState === "all"} onChange={() => setSegState("all")}>
                                    全部
                                  </Tag.CheckableTag>
                                  {(["none", "seen", "in", "bad", "unmatched"] as SegReviewState[]).map((k) => (
                                    <Tooltip key={k} title={SEG_STATE_META[k].hint}>
                                      <Tag.CheckableTag checked={segState === k} onChange={() => setSegState(k)}>
                                        {SEG_STATE_META[k].label} {segCounts[k]}
                                      </Tag.CheckableTag>
                                    </Tooltip>
                                  ))}
                                </Space>

                                {pickedSegKeys.length > 0 && (
                                  <Space
                                    size={6}
                                    wrap
                                    style={{
                                      padding: "6px 10px",
                                      borderRadius: 6,
                                      background: "rgba(22, 119, 255, 0.1)",
                                      border: "1px solid rgba(22, 119, 255, 0.3)",
                                    }}
                                  >
                                    <Typography.Text strong style={{ fontSize: 12 }}>
                                      已选 {pickedSegKeys.length} 条：
                                    </Typography.Text>
                                    <Button
                                      size="small"
                                      type="primary"
                                      loading={segMutating}
                                      onClick={() => toggleCheckSegs(pickedSegKeys, true)}
                                    >
                                      ✓ 标记已抽检
                                    </Button>
                                    <Button
                                      size="small"
                                      loading={segMutating}
                                      onClick={() => toggleCheckSegs(pickedSegKeys, false)}
                                    >
                                      取消抽检
                                    </Button>
                                    <Popconfirm
                                      title={`从「${activeDs.name}」拿掉这 ${pickedSegKeys.length} 条片段？`}
                                      description="直接从训练集快照中剔除并重算统计（不删源标注）；后续用它训练不会再包含这些片段。"
                                      okButtonProps={{ danger: true }}
                                      onConfirm={() => removeSegs(pickedSegKeys)}
                                    >
                                      <Button size="small" danger loading={segMutating}>
                                        拿掉选中 ({pickedSegKeys.length})
                                      </Button>
                                    </Popconfirm>
                                    {pickedItemIds.length > 0 && (
                                      <>
                                        <Divider type="vertical" />
                                        <Button size="small" loading={markingPool} onClick={() => markSegs(pickedItemIds, "in")}>
                                          放入数据池
                                        </Button>
                                        <Button size="small" loading={markingPool} onClick={() => markSegs(pickedItemIds, "seen")}>
                                          看过·未放入
                                        </Button>
                                        <Button size="small" danger loading={markingPool} onClick={() => markSegs(pickedItemIds, "bad")}>
                                          错乱·不适合
                                        </Button>
                                      </>
                                    )}
                                    <Button size="small" type="link" onClick={() => setPickedSegKeys([])}>
                                      清空选择
                                    </Button>
                                  </Space>
                                )}

                                {segGroupByTask ? (
                                  <Table
                                    size="small"
                                    rowKey="groupKey"
                                    loading={loadingSegs}
                                    dataSource={groupedSegRows}
                                    onRow={(g) => ({
                                      style: g.groupKey === lastViewedGroupKey
                                        ? { background: "rgba(22, 119, 255, 0.16)", boxShadow: "inset 3px 0 0 #1677ff" }
                                        : undefined,
                                    })}
                                    pagination={{ current: segPage, pageSize: 25, size: "small", showSizeChanger: true, onChange: (p) => setSegPage(p) }}
                                    scroll={{ x: 1120 }}
                                    columns={[
                                      {
                                        title: "抽检",
                                        width: 105,
                                        render: (_, g) => {
                                          const allDone = g.checkedCount === g.rows.length;
                                          const partDone = g.checkedCount > 0 && !allDone;
                                          const globalSources = Array.from(new Set(g.rows.filter((r) => r.checked_scope === "global" && r.checked_source).map((r) => r.checked_source!)));
                                          const isGlobalOnly = allDone && globalSources.length > 0 && g.rows.every((r) => r.checked_scope === "global");
                                          const tagEl = (
                                            <Tag
                                              color={isGlobalOnly ? "cyan" : allDone ? "green" : partDone ? "orange" : "default"}
                                              style={{ margin: 0, cursor: "pointer" }}
                                              onClick={() => toggleCheckSegs(g.keys, !allDone)}
                                            >
                                              {isGlobalOnly
                                                ? `✓ 全局已核${g.rows.length > 1 ? ` (${g.rows.length})` : ""}`
                                                : allDone
                                                  ? `✓ 已抽检${g.rows.length > 1 ? ` (${g.rows.length})` : ""}`
                                                  : partDone
                                                    ? `${g.checkedCount}/${g.rows.length} 已看`
                                                    : `未抽检${g.rows.length > 1 ? ` (${g.rows.length})` : ""}`}
                                            </Tag>
                                          );
                                          const metaRow = g.rows.find((r) => r.checked_by_name || r.checked_at);
                                          const who = metaRow?.checked_by_name || "";
                                          const rawAt = metaRow?.checked_at ? metaRow.checked_at.replace("T", " ") : "";
                                          const shortAt = rawAt.length >= 16 ? rawAt.slice(5, 16) : rawAt;
                                          const wrapped = globalSources.length > 0 ? (
                                            <Tooltip title={`已在 ${globalSources.join("、")} 核对过${who || rawAt ? `（${[who, rawAt].filter(Boolean).join(" ")}）` : ""}（全局生效，无需重复看）`}>{tagEl}</Tooltip>
                                          ) : (who || rawAt ? <Tooltip title={`核对：${[who, rawAt].filter(Boolean).join(" ")}`}>{tagEl}</Tooltip> : tagEl);
                                          return (
                                            <div style={{ lineHeight: 1.3 }}>
                                              {wrapped}
                                              {(allDone || partDone) && (who || shortAt) && (
                                                <div style={{ fontSize: 11, color: "#8b949e", marginTop: 2, whiteSpace: "nowrap" }}>
                                                  {[who, shortAt].filter(Boolean).join(" ")}
                                                </div>
                                              )}
                                            </div>
                                          );
                                        },
                                      },
                                      {
                                        title: "任务 / 样本",
                                        width: 240,
                                        render: (_, g) => (
                                          <div style={{ lineHeight: 1.35 }}>
                                            <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
                                              <span>#{g.task_id}</span>
                                              {g.groupKey === lastViewedGroupKey && (
                                                <Tag color="processing" style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px" }}>
                                                  刚看过
                                                </Tag>
                                              )}
                                            </div>
                                            <div style={{ fontSize: 11, color: "#8c8c8c", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 225 }} title={g.sample_code}>
                                              {g.sample_code}
                                            </div>
                                          </div>
                                        ),
                                      },
                                      {
                                        title: "狗 / 场地",
                                        width: 155,
                                        render: (_, g) => {
                                          if (!g.dog_name && !g.site_name) return <span style={{ color: "#666" }}>—</span>;
                                          const sc = g.site_name?.includes("博朗旺") ? "geekblue" : g.site_name?.includes("影棚") ? "purple" : g.site_name?.includes("深圳") ? "cyan" : "default";
                                          return (
                                            <div style={{ lineHeight: 1.35 }}>
                                              {g.dog_name && (
                                                <div>
                                                  <span style={{ fontWeight: 600 }}>{g.dog_name}</span>
                                                  {g.dog_size && (
                                                    <Tag color={g.dog_size === "小" ? "lime" : "gold"} style={{ marginLeft: 4, fontSize: 10, lineHeight: "15px", padding: "0 4px" }}>
                                                      {g.dog_size}
                                                    </Tag>
                                                  )}
                                                </div>
                                              )}
                                              {g.site_name && (
                                                <Tag color={sc} style={{ margin: "2px 0 0", fontSize: 10, lineHeight: "15px", padding: "0 4px" }}>
                                                  {g.site_name}
                                                </Tag>
                                              )}
                                            </div>
                                          );
                                        },
                                      },
                                      {
                                        title: "类别 × 段数",
                                        width: 210,
                                        render: (_, g) => (
                                          <Space size={4} wrap>
                                            <Tag color={labelColor(g.leaf)} style={{ margin: 0 }}>{g.leaf}</Tag>
                                            {g.rows.length > 1 && (
                                              <Tag color="blue" style={{ margin: 0 }}>× {g.rows.length} 段</Tag>
                                            )}
                                          </Space>
                                        ),
                                      },
                                      {
                                        title: "时间范围",
                                        width: 200,
                                        sorter: (a, b) => (a.firstStart || "").localeCompare(b.firstStart || ""),
                                        render: (_, g) => (
                                          <Tooltip
                                            title={
                                              <span style={{ whiteSpace: "pre-line" }}>
                                                {g.rows.map((r, i) => `${i + 1}. ${(r.start || "").slice(11, 19)} ~ ${(r.end || "").slice(11, 19)} (${r.seconds ?? "-"}s)${r.checked ? " ✓" : ""}`).join("\n")}
                                              </span>
                                            }
                                          >
                                            <div style={{ fontSize: 12, lineHeight: 1.35 }}>
                                              <div>{g.firstStart.slice(5, 19)}</div>
                                              <div style={{ color: "#8c8c8c" }}>→ {g.lastEnd.slice(11, 19)}</div>
                                            </div>
                                          </Tooltip>
                                        ),
                                      },
                                      {
                                        title: "总时长",
                                        dataIndex: "totalSeconds",
                                        width: 90,
                                        sorter: (a, b) => a.totalSeconds - b.totalSeconds,
                                        render: (v: number) => <span>{v}s</span>,
                                      },
                                      {
                                        title: "操作",
                                        width: 140,
                                        fixed: "right",
                                        render: (_, g) => {
                                          const target = g.rows.find((r) => !r.checked) ?? g.rows[0];
                                          return (
                                            <Space size={4}>
                                              <Button
                                                size="small"
                                                type="link"
                                                loading={wsOpening === g.task_id}
                                                onClick={() => {
                                                  setLastViewedGroupKey(g.groupKey);
                                                  setLastViewedSegKey(segKey(target));
                                                  openTask(
                                                    g.task_id,
                                                    target.start_ms,
                                                    target.item_id != null ? { id: target.item_id, labelName: g.leaf } : undefined
                                                  );
                                                }}
                                              >
                                                看/标{g.rows.length > 1 ? `(${g.rows.length})` : ""}
                                              </Button>
                                              <Popconfirm
                                                title={`拿掉该任务的这 ${g.rows.length} 条「${g.leaf}」片段？`}
                                                description="直接从训练集快照剔除并重算统计，不删源标注。"
                                                okButtonProps={{ danger: true }}
                                                onConfirm={() => removeSegs(g.keys)}
                                              >
                                                <Button size="small" type="link" danger loading={segMutating}>
                                                  拿掉
                                                </Button>
                                              </Popconfirm>
                                            </Space>
                                          );
                                        },
                                      },
                                    ]}
                                  />
                                ) : (
                                <Table<DatasetSegment>
                                  size="small"
                                  rowKey={segKey}
                                  loading={loadingSegs}
                                  dataSource={segRows}
                                  onRow={(r) => ({
                                    style: segKey(r) === lastViewedSegKey
                                      ? { background: "rgba(22, 119, 255, 0.16)", boxShadow: "inset 3px 0 0 #1677ff" }
                                      : undefined,
                                  })}
                                  rowSelection={{
                                    selectedRowKeys: pickedSegKeys,
                                    onChange: (keys) => setPickedSegKeys(keys as string[]),
                                  }}
                                  pagination={{ current: segPage, pageSize: 25, size: "small", showSizeChanger: true, onChange: (p) => setSegPage(p) }}
                                  scroll={{ x: 1280 }}
                                  columns={[
                                    {
                                      title: "抽检",
                                      width: 92,
                                      render: (_, r) => {
                                        const k = segKey(r);
                                        const isGlobal = r.checked && r.checked_scope === "global";
                                        const tagEl = (
                                          <Tag
                                            color={isGlobal ? "cyan" : r.checked ? "green" : "default"}
                                            style={{ margin: 0, cursor: "pointer" }}
                                            onClick={() => toggleCheckSegs([k], !r.checked)}
                                          >
                                            {isGlobal ? "✓ 全局已核" : r.checked ? "✓ 已抽检" : "未抽检"}
                                          </Tag>
                                        );
                                        const who = r.checked_by_name || "";
                                        const rawAt = r.checked_at ? r.checked_at.replace("T", " ") : "";
                                        const shortAt = rawAt.length >= 16 ? rawAt.slice(5, 16) : rawAt;
                                        const wrapped = isGlobal && r.checked_source ? (
                                          <Tooltip title={`已在 ${r.checked_source} 核对过${who || rawAt ? `（${[who, rawAt].filter(Boolean).join(" ")}）` : ""}（全局生效，无需重复看）`}>{tagEl}</Tooltip>
                                        ) : (r.checked && (who || rawAt) ? <Tooltip title={`核对：${[who, rawAt].filter(Boolean).join(" ")}`}>{tagEl}</Tooltip> : tagEl);
                                        return (
                                          <div style={{ lineHeight: 1.3 }}>
                                            {wrapped}
                                            {r.checked && (who || shortAt) && (
                                              <div style={{ fontSize: 11, color: "#8b949e", marginTop: 2, whiteSpace: "nowrap" }}>
                                                {[who, shortAt].filter(Boolean).join(" ")}
                                              </div>
                                            )}
                                          </div>
                                        );
                                      },
                                    },
                                    {
                                      title: "任务 / 样本",
                                      width: 240,
                                      render: (_, r) => (
                                        <div style={{ lineHeight: 1.35 }}>
                                          <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
                                            <span>#{r.task_id}</span>
                                            {segKey(r) === lastViewedSegKey && (
                                              <Tag color="processing" style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 5px" }}>
                                                刚看过
                                              </Tag>
                                            )}
                                          </div>
                                          <div style={{ fontSize: 11, color: "#8c8c8c", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 225 }} title={r.sample_code}>
                                            {r.sample_code}
                                          </div>
                                        </div>
                                      ),
                                    },
                                    {
                                      title: "狗 / 场地",
                                      width: 155,
                                      render: (_, r) => {
                                        if (!r.dog_name && !r.site_name) return <span style={{ color: "#666" }}>—</span>;
                                        const sc = r.site_name?.includes("博朗旺") ? "geekblue" : r.site_name?.includes("影棚") ? "purple" : r.site_name?.includes("深圳") ? "cyan" : "default";
                                        return (
                                          <div style={{ lineHeight: 1.35 }}>
                                            {r.dog_name && (
                                              <div>
                                                <span style={{ fontWeight: 600 }}>{r.dog_name}</span>
                                                {r.dog_size && (
                                                  <Tag color={r.dog_size === "小" ? "lime" : "gold"} style={{ marginLeft: 4, fontSize: 10, lineHeight: "15px", padding: "0 4px" }}>
                                                    {r.dog_size}
                                                  </Tag>
                                                )}
                                              </div>
                                            )}
                                            {r.site_name && (
                                              <Tag color={sc} style={{ margin: "2px 0 0", fontSize: 10, lineHeight: "15px", padding: "0 4px" }}>
                                                {r.site_name}
                                              </Tag>
                                            )}
                                          </div>
                                        );
                                      },
                                    },
                                    {
                                      title: "类别",
                                      dataIndex: "label",
                                      width: 195,
                                      render: (_v: string, r: DatasetSegment) => {
                                        const leaf = leafOf(r);
                                        return (
                                          <div style={{ lineHeight: 1.35 }}>
                                            <Tag color={labelColor(leaf)} style={{ margin: 0 }}>{leaf}</Tag>
                                            {r.dirty_reason && (
                                              <div>
                                                <Tooltip title={r.dirty_reason}>
                                                  <Tag color={r.dirty_level === "error" ? "red" : "orange"} style={{ margin: "3px 0 0", fontSize: 10, lineHeight: "15px", padding: "0 4px" }}>
                                                    ⚠ {r.dirty_level === "error" ? "极可疑超长" : r.dirty_reason.split("（")[0]}
                                                  </Tag>
                                                </Tooltip>
                                              </div>
                                            )}
                                          </div>
                                        );
                                      },
                                    },
                                    {
                                      title: "时间窗口",
                                      width: 185,
                                      sorter: (a, b) => (a.start || "").localeCompare(b.start || ""),
                                      render: (_, r) => (
                                        <div style={{ fontSize: 12, lineHeight: 1.35 }}>
                                          <div>{(r.start || "").slice(5, 19)}</div>
                                          <div style={{ color: "#8c8c8c" }}>→ {(r.end || "").slice(11, 19)}</div>
                                        </div>
                                      ),
                                    },
                                    {
                                      title: "时长",
                                      dataIndex: "seconds",
                                      width: 82,
                                      sorter: (a, b) => (a.seconds ?? 0) - (b.seconds ?? 0),
                                      render: (v: number | null) =>
                                        v != null ? (
                                          <span style={{ color: v < 2 ? "#faad14" : undefined, fontWeight: v < 2 ? 600 : 400 }}>
                                            {v}s
                                          </span>
                                        ) : "-",
                                    },
                                    {
                                      title: "数据池复审",
                                      width: 115,
                                      render: (_, r) => {
                                        const st = segStateOf(r);
                                        return (
                                          <Tooltip title={SEG_STATE_META[st].hint}>
                                            <Tag color={SEG_STATE_META[st].color} style={{ margin: 0 }}>{SEG_STATE_META[st].label}</Tag>
                                          </Tooltip>
                                        );
                                      },
                                    },
                                    {
                                      title: "操作",
                                      width: 175,
                                      fixed: "right",
                                      render: (_, r) => {
                                        const k = segKey(r);
                                        return (
                                          <Space size={0}>
                                            <Tooltip title={r.start_ms == null ? "老快照未记时间偏移，点进去会停在开头" : "在工作台打开对应时刻看视频/改标注"}>
                                              <Button
                                                size="small"
                                                type="link"
                                                loading={wsOpening === r.task_id}
                                                onClick={() => {
                                                  setLastViewedSegKey(segKey(r));
                                                  setLastViewedGroupKey(`${r.task_id}|${leafOf(r)}`);
                                                  openTask(
                                                    r.task_id,
                                                    r.start_ms,
                                                    r.item_id != null ? { id: r.item_id, labelName: leafOf(r) } : undefined
                                                  );
                                                }}
                                              >
                                                看/标
                                              </Button>
                                            </Tooltip>
                                            {r.item_id != null && (
                                              <Dropdown
                                                menu={{
                                                  items: [
                                                    { key: "in", label: "放入数据池" },
                                                    { key: "seen", label: "看过·未放入" },
                                                    { key: "bad", label: "错乱·不适合" },
                                                    { key: "none", label: "清除标记" },
                                                  ],
                                                  onClick: ({ key }) => markSegs([r.item_id!], key as PoolReviewMark),
                                                }}
                                              >
                                                <Button size="small" type="link">池标</Button>
                                              </Dropdown>
                                            )}
                                            <Popconfirm
                                              title="从这个训练集拿掉这一段？"
                                              description="直接从训练集快照剔除并实时重算统计，不删源标注。"
                                              okButtonProps={{ danger: true }}
                                              onConfirm={() => removeSegs([k])}
                                            >
                                              <Button size="small" type="link" danger loading={segMutating}>
                                                拿掉
                                              </Button>
                                            </Popconfirm>
                                          </Space>
                                        );
                                      },
                                    },
                                  ]}
                                />
                                )}
                              </Space>
                            ),
                          },
                          {
                            key: "health",
                            label: (
                              <span>
                                质量体检
                                {(activeDs.n_label_conflicts ?? 0) > 0 && (
                                  <Tag color="red" style={{ marginLeft: 6, marginRight: 0, fontSize: 11 }}>
                                    冲突 {activeDs.n_label_conflicts}
                                  </Tag>
                                )}
                              </span>
                            ),
                            children: (
                              <Space direction="vertical" style={{ width: "100%" }} size={12}>
                                <Descriptions size="small" column={2} bordered>
                                  <Descriptions.Item label="日期范围">
                                    {activeDs.date_from || "不限"} ~ {activeDs.date_to || "不限"}
                                  </Descriptions.Item>
                                  <Descriptions.Item label="取法">
                                    {activeDs.scope === "reviewed"
                                      ? "按片段取（人确认过的）"
                                      : activeDs.scope === "pool"
                                        ? "数据池筛选导出"
                                        : activeDs.scope === "public"
                                          ? "外部公开数据集"
                                          : "只用审核通过的任务"}
                                  </Descriptions.Item>
                                  <Descriptions.Item label="任务 / 片段">
                                    {activeDs.n_tasks} / {activeDs.n_segments}
                                  </Descriptions.Item>
                                  <Descriptions.Item label="总时长">{activeDs.total_hours} 小时</Descriptions.Item>
                                  <Descriptions.Item label="待定挖掉">{activeDs.n_uncertain_excluded ?? 0} 段</Descriptions.Item>
                                  <Descriptions.Item label="同类别重叠并掉">{activeDs.n_merged_overlaps ?? 0} 段</Descriptions.Item>
                                  <Descriptions.Item label="类别冲突">
                                    <span style={{ color: activeDs.n_label_conflicts ? "#cf1322" : undefined }}>
                                      {activeDs.n_label_conflicts ?? 0} 处
                                      {!!activeDs.label_conflict_excluded_sec && `（挖掉 ${activeDs.label_conflict_excluded_sec} 秒）`}
                                    </span>
                                  </Descriptions.Item>
                                  <Descriptions.Item label="掉数据挖掉">{activeDs.missing_excluded_min ?? 0} 分钟</Descriptions.Item>
                                  <Descriptions.Item label="各类别段数" span={2}>
                                    <Space size={4} wrap>
                                      <Button size="small" type="link" style={{ paddingLeft: 0 }} onClick={() => setStatsFor([activeDs.name])}>
                                        按时长看
                                      </Button>
                                      {Object.entries(activeDs.labels).map(([k, v]) => (
                                        <Tag key={k} color={labelColor(k)}>{k} {v}</Tag>
                                      ))}
                                    </Space>
                                  </Descriptions.Item>
                                  <Descriptions.Item label="导出文件" span={2}>
                                    <Typography.Text code copyable style={{ fontSize: 12 }}>{activeDs.export_json}</Typography.Text>
                                  </Descriptions.Item>
                                </Descriptions>

                                {(activeDs.conflicts?.length ?? 0) > 0 && (
                                  <div>
                                    <Space size={8} wrap>
                                      <Typography.Text strong>
                                        类别冲突（{activeDs.n_label_conflicts ?? 0} 处，共挖掉 {activeDs.label_conflict_excluded_sec ?? 0} 秒）
                                      </Typography.Text>
                                      <Button
                                        size="small"
                                        loading={segMutating}
                                        onClick={async () => {
                                          setSegMutating(true);
                                          try {
                                            const r = await syncDatasetConflicts(activeDs.name);
                                            if (r.resolved > 0) {
                                              message.success(`已核对并清除 ${r.resolved} 处已修复的冲突，剩余 ${r.remaining} 处`);
                                              qc.invalidateQueries({ queryKey: ["train-datasets"] });
                                            } else {
                                              message.info(`核对完成，当前仍有 ${r.remaining} 处冲突未消除`);
                                            }
                                          } finally {
                                            setSegMutating(false);
                                          }
                                        }}
                                      >
                                        刷新冲突状态
                                      </Button>
                                    </Space>
                                    <Table
                                      style={{ marginTop: 6 }}
                                      size="small"
                                      rowKey={(r) => `${r.task_id}-${r.start_ms}`}
                                      dataSource={activeDs.conflicts}
                                      pagination={{ pageSize: 10, size: "small" }}
                                      columns={[
                                        { title: "任务", dataIndex: "task_id", width: 80 },
                                        { title: "样本", dataIndex: "sample_code", ellipsis: true },
                                        {
                                          title: "两个类别",
                                          width: 200,
                                          render: (_, r) => (
                                            <Space size={4}>
                                              <Tag color={labelColor(r.label_a)}>{r.label_a}</Tag>
                                              <Tag color={labelColor(r.label_b)}>{r.label_b}</Tag>
                                            </Space>
                                          ),
                                        },
                                        { title: "挖掉(秒)", dataIndex: "seconds", width: 90 },
                                        {
                                          title: "",
                                          width: 80,
                                          render: (_, r) => (
                                            <Button size="small" type="link" loading={wsOpening === r.task_id} onClick={() => openTask(r.task_id, r.start_ms)}>
                                              去修
                                            </Button>
                                          ),
                                        },
                                      ]}
                                    />
                                  </div>
                                )}

                                <div>
                                  <Space size={8} wrap>
                                    <Button size="small" loading={checking} onClick={() => runCheck(activeDs.name)}>
                                      检查重复 / 重叠
                                    </Button>
                                    <Popconfirm
                                      title="对这份数据集一键去重？"
                                      description="对文件里每个任务合并同类别重叠段、去掉被细类盖住的粗类段（改的是源标注）。"
                                      onConfirm={() => runDedupe(activeDs.name)}
                                    >
                                      <Button size="small" loading={deduping}>一键去重</Button>
                                    </Popconfirm>
                                  </Space>
                                  {checkRes && (
                                    <Alert
                                      style={{ marginTop: 8 }}
                                      type={checkRes.n_exact_dups || checkRes.n_overlaps ? "warning" : "success"}
                                      showIcon
                                      message={`体检完成：共 ${checkRes.n_segments} 段，完全重复 ${checkRes.n_exact_dups} 处，时间重叠 ${checkRes.n_overlaps} 处`}
                                    />
                                  )}
                                </div>

                                <div>
                                  <Typography.Text strong>跳过的任务 / 提示（{activeDs.warnings.length}）</Typography.Text>
                                  {activeDs.warnings.length === 0 ? (
                                    <div style={{ color: "#888", fontSize: 12, marginTop: 4 }}>没有跳过任何任务</div>
                                  ) : (
                                    <div style={{ maxHeight: 220, overflow: "auto", fontSize: 12, marginTop: 4 }}>
                                      {activeDs.warnings.map((w, i) => <div key={i}>{w}</div>)}
                                    </div>
                                  )}
                                </div>
                              </Space>
                            ),
                          },
                          {
                            key: "models",
                            label: `关联模型 (${activeModels.length})`,
                            children: activeModels.length === 0 ? (
                              <Typography.Text type="secondary">还没有用这份数据集训练过模型。</Typography.Text>
                            ) : (
                              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(340px, 1fr))", gap: 10 }}>
                                {activeModels.map((v) => {
                                  const isListed = !!v.listed;
                                  const isDone = v.status === "done";
                                  const accent = isListed ? "#4096ff" : isDone ? "#9254de" : "#faad14";
                                  const bg = isListed ? "rgba(22, 119, 255, 0.14)" : isDone ? "rgba(114, 46, 209, 0.14)" : "rgba(250, 173, 20, 0.12)";
                                  const pillBg = isListed ? "#1677ff" : isDone ? "#722ed1" : "#d48806";
                                  const pillText = isListed ? "已启用" : isDone ? archShort(v.model_type) : v.status;
                                  const f1 = shownF1(v);
                                  const shortTime = (v.created_at || "").slice(5, 16).replace("T", " ");
                                  return (
                                    <div
                                      key={v.id}
                                      onClick={() => setTab("runs")}
                                      style={{
                                        borderRadius: 8,
                                        padding: "10px 12px",
                                        background: bg,
                                        borderLeft: `3px solid ${accent}`,
                                        cursor: "pointer",
                                      }}
                                    >
                                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                          <span style={{ background: pillBg, color: "#fff", fontSize: 11, fontWeight: 600, padding: "1px 6px", borderRadius: 4 }}>
                                            {pillText}
                                          </span>
                                          <span style={{ color: "#f5f5f5", fontWeight: 700, fontSize: 13 }}>训练 #{v.id}</span>
                                          {isListed && <span style={{ color: "#91caff", fontSize: 11 }}>{archShort(v.model_type)}</span>}
                                        </div>
                                        <span style={{ color: "#8c8c8c", fontSize: 11 }}>{shortTime}</span>
                                      </div>
                                      {(f1 != null || v.model_version) && (
                                        <div style={{ display: "flex", gap: 8, marginTop: 4, fontSize: 12 }}>
                                          {f1 != null && <span style={{ color: isListed ? "#69b1ff" : "#b37feb", fontWeight: 600 }}>Macro-F1 {(f1 * 100).toFixed(1)}%</span>}
                                          {v.model_version && <span style={{ color: "#999", fontSize: 11 }}>{v.model_version}</span>}
                                        </div>
                                      )}
                                      {v.note && (
                                        <div style={{ color: "#bfbfbf", fontSize: 12, lineHeight: 1.45, marginTop: 4 }}>
                                          {v.note}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            ),
                          },
                        ]}
                      />
                    </Space>
                  );
                })()}

              </>
            ),
          },
          {
            key: "runs",
            label: "训练记录",
            children: (
              <Table
                rowKey="id"
                size="small"
                loading={loadingV}
                dataSource={versions ?? []}
                pagination={{ pageSize: 20 }}
                // 不要横向滚动条：列都允许换行，操作按钮折成多行。宁可一行高一点，
                // 也别让人左右拖着找「删除」在哪
                tableLayout="auto"
                columns={[
                  {
                    title: "ID",
                    dataIndex: "id",
                    width: 112,
                    render: (id: number, v: ModelVersion) => {
                      const recs = deliveriesByVersion.get(id) ?? [];
                      const deliveredRecs = recs.filter((r) => r.status === "delivered");
                      const baselineRecs = recs.filter((r) => r.status === "baseline");
                      return (
                        <div>
                          <div style={{ fontWeight: deliveredRecs.length ? 600 : undefined }}>{id}</div>
                          {/* 启用状态用颜色标出来：不显眼的话得逐行去操作列里反推「现在停没停」 */}
                          {v.status === "done" && v.model_path && (
                            <Tag color={v.listed ? "green" : "default"} style={{ marginInlineEnd: 0, marginTop: 2 }}>
                              {v.listed ? "启用" : "停用"}
                            </Tag>
                          )}
                          {deliveredRecs.length > 0 && (
                            <Tooltip
                              title={
                                <div>
                                  <div style={{ fontWeight: 600, marginBottom: 4 }}>已交付刘工（点击查看台账）</div>
                                  {deliveredRecs.map((r) => (
                                    <div key={r.id} style={{ fontSize: 12 }}>
                                      • {r.delivered_at}：{r.summary || "端侧交付包"}
                                    </div>
                                  ))}
                                </div>
                              }
                            >
                              <Tag
                                color="#cf1322"
                                style={{ marginInlineEnd: 0, marginTop: 4, fontWeight: 600, cursor: "pointer", display: "block", width: "fit-content" }}
                                onClick={() => setTab("deliveries")}
                              >
                                🚀 已交付刘工
                              </Tag>
                            </Tooltip>
                          )}
                          {deliveredRecs.length === 0 && baselineRecs.length > 0 && (
                            <Tooltip
                              title={
                                <div>
                                  <div style={{ fontWeight: 600, marginBottom: 4 }}>对照基准版本（点击查看台账）</div>
                                  {baselineRecs.map((r) => (
                                    <div key={r.id} style={{ fontSize: 12 }}>
                                      • {r.delivered_at}：{r.summary || "对照基准"}
                                    </div>
                                  ))}
                                </div>
                              }
                            >
                              <Tag
                                color="purple"
                                style={{ marginInlineEnd: 0, marginTop: 4, fontWeight: 600, cursor: "pointer", display: "block", width: "fit-content" }}
                                onClick={() => setTab("deliveries")}
                              >
                                📌 对照基准
                              </Tag>
                            </Tooltip>
                          )}
                        </div>
                      );
                    },
                  },
                  {
                    title: "状态",
                    width: 80,
                    render: (_, v: ModelVersion) => (
                      <Tag color={STATUS_META[v.status].color}>{STATUS_META[v.status].label}</Tag>
                    ),
                  },
                  {
                    title: "训练模型",
                    width: 320,
                    render: (_, v: ModelVersion) => {
                      const sp = specOf(v);
                      const m = metricsOf(v) ?? {};
                      const isM2M = Boolean(sp.m2m || m.m2m || sp.label_mode === "frame" || m.label_mode === "frame");
                      const ws = windowOf(v);
                      return (
                        <Tooltip title={renderModelHoverTip(v)} overlayStyle={{ maxWidth: 440 }} placement="topLeft">
                          <div style={{ fontSize: 12, lineHeight: 1.5, cursor: "help" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 2 }}>
                              <b style={{ fontSize: 12.5, wordBreak: "break-all" }}>{v.model_version || `${v.model_type}#${v.id}`}</b>
                              <a
                                onClick={(e) => { e.stopPropagation(); setNoteModal(v); setNoteDraft(v.note || ""); }}
                                style={{ fontSize: 11, fontWeight: 400 }}
                              >
                                {v.note ? "改备注" : "+备注"}
                              </a>
                            </div>
                            {v.note ? (
                              <div style={{ color: "#4096ff", fontSize: 11.5, marginBottom: 4, maxWidth: 310, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                📝 {v.note}
                              </div>
                            ) : null}
                            <Space size={4} wrap>
                              <Tag color="blue" style={{ margin: 0 }}>{v.model_type}</Tag>
                              <Tooltip
                                title={
                                  isM2M
                                    ? "Many-to-Many（逐帧输出）：一次推理对窗口内每一帧输出概率，直接切分起止"
                                    : "Many-to-One（整窗输出）：一次推理输出该时间窗口的单个分类概率，经滑窗+Viterbi/精修还原起止"
                                }
                              >
                                <Tag color={isM2M ? "magenta" : "geekblue"} style={{ margin: 0 }}>
                                  {isM2M ? "M2M 逐帧" : "M2O 整窗"}
                                </Tag>
                              </Tooltip>
                              <Tag color={Number(sp.axes) === 3 ? "purple" : undefined} style={{ margin: 0 }}>
                                {Number(sp.axes) === 3 ? "3 轴" : "6 轴"}
                              </Tag>
                              <Tag color={Number(sp.hz) === 31.25 || Number(sp.hz) === 15.625 ? "gold" : undefined} style={{ margin: 0 }}>
                                {String(sp.hz ?? 16)}Hz
                              </Tag>
                              {ws && (
                                <Tag color={ws.win >= 6 ? "volcano" : ws.win >= 4 ? "orange" : undefined} style={{ margin: 0 }}>
                                  窗 {ws.win}s / 步 {ws.stride}s
                                </Tag>
                              )}
                              {Boolean(sp.edge_size) && <Tag color="cyan" style={{ margin: 0 }}>端侧尺寸</Tag>}
                              {sp.channel_mode === "inv_pose" && (
                                <Tooltip title="SO(3) 3D 旋转不变 + 相对低头倾角通道（饮食/抓挠兼得）">
                                  <Tag color="green" style={{ margin: 0 }}>inv_pose</Tag>
                                </Tooltip>
                              )}
                              {sp.channel_mode === "inv" && (
                                <Tooltip title="方向无关输入 + 旋转增强：佩戴方向不影响识别">
                                  <Tag color="green" style={{ margin: 0 }}>方向无关</Tag>
                                </Tooltip>
                              )}
                            </Space>
                          </div>
                        </Tooltip>
                      );
                    },
                  },
                  {
                    title: <Tooltip title="macro-F1：各类别 F1 的平均，每一类算一票。少数类（抓挠）训不好这个数就上不去——比准确率更能说明问题">F1</Tooltip>,
                    width: 70,
                    sorter: (a, b) => (shownF1(a) ?? -1) - (shownF1(b) ?? -1),
                    render: (_, v: ModelVersion) => {
                      const f1 = f1Of(v);
                      if (f1 == null) return "-";
                      const m = metricsOf(v) ?? {};
                      if (m.pipeline !== "v2") return <b>{f1.toFixed(3)}</b>;
                      const main = mainOf(v);
                      const pd = (m.per_dataset ?? {}) as Record<string, {
                        macro_f1: number; n: number; segment_macro_f1?: number;
                        per_class?: Record<string, Record<string, number>>;
                        scratch_segments?: { recall?: number | null; precision?: number | null };
                      }>;
                      const seg = m.segment_macro_f1 as number | undefined;
                      const sc = m.scratch_segments as Prf | undefined;
                      const sw = prfOfClass(m.per_class as Record<string, Record<string, number>> | undefined);
                      const sites = scratchSites(v);
                      const scoreColor = (x?: number | null) =>
                        x == null ? "#888" : x >= 0.8 ? "#52c41a" : x >= 0.6 ? "#faad14" : "#ff4d4f";
                      const MiniBar = ({ val }: { val?: number | null }) => {
                        const pct = val == null ? 0 : Math.max(0, Math.min(100, val * 100));
                        return (
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                            <span style={{ width: 42, height: 6, borderRadius: 3, background: "rgba(128,128,128,0.22)", overflow: "hidden", display: "inline-block" }}>
                              <span style={{ display: "block", height: "100%", width: `${pct}%`, background: scoreColor(val), borderRadius: 3 }} />
                            </span>
                            <b style={{ color: scoreColor(val), fontVariantNumeric: "tabular-nums", minWidth: 34, textAlign: "right" }}>
                              {val == null ? "-" : val.toFixed(2)}
                            </b>
                          </span>
                        );
                      };
                      const cards = [
                        { label: "抓挠·窗口级", color: "#4096ff", bg: "rgba(22,119,255,0.12)", f1: sw?.f1, r: sw?.recall, p: sw?.precision },
                        { label: "抓挠·片段宽松", color: "#b37feb", bg: "rgba(114,46,209,0.14)", f1: sc ? f1OrCalc(sc) : null, r: sc?.recall, p: sc?.precision },
                        { label: "抓挠·事件(IoU50)", color: "#36cfc9", bg: "rgba(19,194,194,0.12)", f1: sites?.totalEv?.f1, r: sites?.totalEv?.recall, p: sites?.totalEv?.precision },
                      ].filter((c) => c.f1 != null || c.r != null || c.p != null);
                      const f1Card = (
                        <div style={{ width: 520, maxHeight: "70vh", overflowY: "auto", fontSize: 12, paddingRight: 4 }}>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                            <span style={{ fontWeight: 600 }}>分组交叉验证成绩（新版）</span>
                            <Space size={6}>
                              {main && <Tag color="purple" style={{ marginInlineEnd: 0 }}>主集 {main.macro_f1.toFixed(3)}</Tag>}
                              <Tag style={{ marginInlineEnd: 0 }}>总 macro {f1.toFixed(3)}</Tag>
                              {seg != null && <Tag color="blue" style={{ marginInlineEnd: 0 }}>片段 macro {seg.toFixed(3)}</Tag>}
                            </Space>
                          </div>
                          {cards.length > 0 && (
                            <div style={{ display: "grid", gridTemplateColumns: `repeat(${cards.length}, 1fr)`, gap: 8, marginBottom: 10 }}>
                              {cards.map((c) => (
                                <div key={c.label} style={{ padding: "6px 8px", borderRadius: 6, background: c.bg, borderLeft: `3px solid ${c.color}` }}>
                                  <div style={{ fontSize: 11, color: c.color, fontWeight: 600 }}>{c.label}</div>
                                  <div style={{ fontSize: 18, fontWeight: 700, color: scoreColor(c.f1), lineHeight: 1.3 }}>
                                    {c.f1 != null ? c.f1.toFixed(3) : "-"}
                                  </div>
                                  <div style={{ fontSize: 11, opacity: 0.78 }}>
                                    查全 {prfText(c.r)} · 查准 {prfText(c.p)}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                          {sites && (
                            <div style={{ marginBottom: 10 }}>
                              <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 12 }}>抓挠 · 按场地对照</div>
                              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                                <thead>
                                  <tr style={{ opacity: 0.65, borderBottom: "1px solid rgba(128,128,128,0.25)" }}>
                                    <th style={{ textAlign: "left", padding: "3px 4px" }}>场地</th>
                                    <th style={{ textAlign: "right", padding: "3px 4px" }}>窗口 F1</th>
                                    <th style={{ textAlign: "right", padding: "3px 4px" }}>片段 F1</th>
                                    <th style={{ textAlign: "right", padding: "3px 4px" }}>事件 F1</th>
                                    <th style={{ textAlign: "right", padding: "3px 4px" }}>标 / 报</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {sites.rows.map(([sk, r]) => {
                                    const w = prfOfClass(r.per_class);
                                    const sF1 = r.scratch_segments ? f1OrCalc(r.scratch_segments) : null;
                                    const eF1 = r.scratch_events?.f1;
                                    return (
                                      <tr key={sk} style={{ borderBottom: "1px solid rgba(128,128,128,0.12)" }}>
                                        <td style={{ padding: "4px 4px", fontWeight: 500 }}>
                                          {r.name || sk}
                                          {r.n_windows != null && <span style={{ opacity: 0.55, marginLeft: 4 }}>({(r.n_windows / 1000).toFixed(1)}k)</span>}
                                        </td>
                                        <td style={{ textAlign: "right", padding: "4px 4px" }}><MiniBar val={w?.f1} /></td>
                                        <td style={{ textAlign: "right", padding: "4px 4px" }}><MiniBar val={sF1} /></td>
                                        <td style={{ textAlign: "right", padding: "4px 4px" }}><MiniBar val={eF1} /></td>
                                        <td style={{ textAlign: "right", padding: "4px 4px", opacity: 0.75, whiteSpace: "nowrap" }}>
                                          {r.scratch_segments?.n_gt ?? "-"} / {r.scratch_segments?.n_pred ?? "-"}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                  <tr style={{ background: "rgba(128,128,128,0.10)", fontWeight: 600 }}>
                                    <td style={{ padding: "4px 4px" }}>合计</td>
                                    <td style={{ textAlign: "right", padding: "4px 4px" }}><MiniBar val={sites.totalWin?.f1} /></td>
                                    <td style={{ textAlign: "right", padding: "4px 4px" }}><MiniBar val={sites.total ? f1OrCalc(sites.total) : null} /></td>
                                    <td style={{ textAlign: "right", padding: "4px 4px" }}><MiniBar val={sites.totalEv?.f1} /></td>
                                    <td style={{ textAlign: "right", padding: "4px 4px", opacity: 0.7 }}>—</td>
                                  </tr>
                                </tbody>
                              </table>
                            </div>
                          )}
                          {Object.keys(pd).length > 0 && (
                            <div>
                              <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 12 }}>分数据集（多数据集各自得分）</div>
                              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                                <thead>
                                  <tr style={{ opacity: 0.65, borderBottom: "1px solid rgba(128,128,128,0.25)" }}>
                                    <th style={{ textAlign: "left", padding: "3px 4px" }}>数据集</th>
                                    <th style={{ textAlign: "right", padding: "3px 4px" }}>macro F1</th>
                                    <th style={{ textAlign: "right", padding: "3px 4px" }}>抓挠窗口 F1</th>
                                    <th style={{ textAlign: "right", padding: "3px 4px" }}>窗数</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {Object.entries(pd).map(([d, r]) => {
                                    const w = prfOfClass(r.per_class);
                                    return (
                                      <tr key={d} style={{ borderBottom: "1px solid rgba(128,128,128,0.12)" }}>
                                        <td style={{ padding: "4px 4px", maxWidth: 210, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={d}>
                                          {d}
                                        </td>
                                        <td style={{ textAlign: "right", padding: "4px 4px" }}><MiniBar val={r.macro_f1} /></td>
                                        <td style={{ textAlign: "right", padding: "4px 4px" }}><MiniBar val={w?.f1} /></td>
                                        <td style={{ textAlign: "right", padding: "4px 4px", opacity: 0.7, whiteSpace: "nowrap" }}>{r.n.toLocaleString()}</td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      );
                      return (
                        <Popover placement="right" content={f1Card} overlayInnerStyle={{ padding: "10px 12px" }}>
                          <span style={{ cursor: "pointer" }}>
                            <b>{(main?.macro_f1 ?? f1).toFixed(3)}</b>
                            <Tag color="purple" style={{ marginLeft: 4, marginInlineEnd: 0 }}>新版</Tag>
                            {main && <div style={{ fontSize: 11, opacity: 0.6, whiteSpace: "nowrap" }}>主数据集 · 全部 {f1.toFixed(3)}</div>}
                          </span>
                        </Popover>
                      );
                    },
                  },
                  {
                    title: <Tooltip title="每一类自己的 F1（绿 ≥0.8，黄 ≥0.6，红 <0.6）。**看这一列比看总的 F1 有用**：静止占了大头的话总分会很好看，而抓挠可能是红的">各类 F1</Tooltip>,
                    render: (_, v: ModelVersion) => {
                      // 新版流程：默认看主数据集那份（全部合在一起的会被标得粗的老数据拉低）
                      const main = mainOf(v);
                      const pc = main?.per_class
                        ? Object.entries(main.per_class).map(([cls, m]) => ({ cls, p: m.precision ?? 0, r: m.recall ?? 0, f1: m["f1-score"] ?? 0 }))
                        : perClassOf(v);
                      if (!pc.length) return "-";
                      const all = main ? [...perClassOf(v)].sort((a, b) => b.f1 - a.f1) : [];
                      const dsRows = main ? datasetRows(v) : [];
                      const barColor = (x: number) => (x >= 0.8 ? "#52c41a" : x >= 0.6 ? "#faad14" : "#ff4d4f");
                      return (
                        <Space size={2} wrap>
                          {main && (
                            <Popover
                              placement="bottomLeft"
                              overlayInnerStyle={{ padding: "10px 12px" }}
                              content={
                                <div style={{ width: 410, maxHeight: "68vh", overflowY: "auto", fontSize: 12 }}>
                                  <div style={{ fontWeight: 600, marginBottom: 6 }}>
                                    训练用了 {dsRows.length} 份数据集
                                  </div>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 10 }}>
                                    {dsRows.map((r) => (
                                      <div key={r.name} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 11 }}>
                                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.name}>{r.name}</span>
                                        <Tag color={r.excl.length === 0 ? "blue" : "orange"} style={{ marginInlineEnd: 0, flexShrink: 0, fontSize: 11 }}>
                                          {r.excl.length === 0 ? "整份" : `只用 ${r.kept.map(([c]) => c).join("、") || "—"}`}
                                        </Tag>
                                      </div>
                                    ))}
                                  </div>
                                  <div style={{ borderTop: "1px solid rgba(128,128,128,0.25)", paddingTop: 8, marginBottom: 6, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                    <span style={{ fontWeight: 600 }}>全部数据集合计 · 各类别 F1</span>
                                    <span style={{ fontSize: 11, opacity: 0.65 }}>列表默认仅展示主集 {main.name}</span>
                                  </div>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                                    {all.map((c) => (
                                      <div key={c.cls} style={{ display: "grid", gridTemplateColumns: "72px 1fr 38px 94px", alignItems: "center", gap: 8, fontSize: 11 }}>
                                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 500 }}>{c.cls}</span>
                                        <div style={{ height: 7, borderRadius: 4, background: "rgba(128,128,128,0.22)", overflow: "hidden" }}>
                                          <div style={{ height: "100%", width: `${Math.max(2, Math.min(100, c.f1 * 100))}%`, background: barColor(c.f1), borderRadius: 4 }} />
                                        </div>
                                        <b style={{ color: barColor(c.f1), textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{c.f1.toFixed(2)}</b>
                                        <span style={{ opacity: 0.7, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                          P {c.p.toFixed(2)} · R {c.r.toFixed(2)}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              }
                            >
                              <Tag style={{ marginInlineEnd: 0, cursor: "pointer" }}>主数据集</Tag>
                            </Popover>
                          )}
                          {pc.map((c) => {
                            const hasSites = c.cls === "抓挠" && !!scratchSites(v);
                            const metricRows = [
                              { name: "F1", val: c.f1 },
                              { name: "精确率", val: c.p },
                              { name: "召回率", val: c.r },
                            ];
                            const card = (
                              <div style={{ width: hasSites ? 460 : 210, maxHeight: "64vh", overflowY: "auto", fontSize: 12 }}>
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                                  <span style={{ fontWeight: 600 }}>{c.cls} · 窗口级指标</span>
                                  <Tag color={f1Color(c.f1)} style={{ marginInlineEnd: 0 }}>F1 {c.f1.toFixed(2)}</Tag>
                                </div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {metricRows.map((mr) => (
                                    <div key={mr.name} style={{ display: "grid", gridTemplateColumns: "46px 1fr 38px", alignItems: "center", gap: 6, fontSize: 11 }}>
                                      <span style={{ opacity: 0.75 }}>{mr.name}</span>
                                      <div style={{ height: 6, borderRadius: 3, background: "rgba(128,128,128,0.22)", overflow: "hidden" }}>
                                        <div style={{ height: "100%", width: `${Math.max(2, Math.min(100, mr.val * 100))}%`, background: barColor(mr.val), borderRadius: 3 }} />
                                      </div>
                                      <b style={{ color: barColor(mr.val), textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{mr.val.toFixed(2)}</b>
                                    </div>
                                  ))}
                                </div>
                                {hasSites && (
                                  <div style={{ marginTop: 10, paddingTop: 8, borderTop: "1px solid rgba(128,128,128,0.22)" }}>
                                    <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 12 }}>
                                      按场地对照 <span style={{ fontWeight: 400, fontSize: 11, opacity: 0.6 }}>（悬停数字看查全/查准）</span>
                                    </div>
                                    {scratchSiteTip(v)}
                                  </div>
                                )}
                              </div>
                            );
                            return (
                              <Popover key={c.cls} placement="bottomLeft" overlayInnerStyle={{ padding: "10px 12px" }} content={card}>
                                <Tag color={f1Color(c.f1)} style={{ marginInlineEnd: 0, cursor: "pointer" }}>
                                  {c.cls} {c.f1.toFixed(2)}
                                </Tag>
                              </Popover>
                            );
                          })}
                        </Space>
                      );
                    },
                  },
                  {
                    title: (
                      <Tooltip title="「导出到端侧」之后才有：用板上那份 C 在留出集上跑出来的成绩——rf 是 float32 特征 + 量化过的叶子，cnn 是 int8 量化后的网络。跟左边服务器上的数不是一回事，这个才是项圈上会有的效果">
                        端侧 F1（板上 C · int8）
                      </Tooltip>
                    ),
                    render: (_, v: ModelVersion) => {
                      const e = edgeOf(v);
                      if (!e) return <span style={{ color: "#999" }}>—</span>;
                      const pc = Object.entries(e.per_class ?? {}).map(([cls, m]) => ({ cls, f1: m["f1-score"] ?? 0, p: m.precision ?? 0, r: m.recall ?? 0 }));
                      return (
                        <Space size={2} wrap>
                          <Tooltip title={`端侧${v.model_type === "cnn" ? "（int8）" : ""} macro-F1 ${e.macro_f1.toFixed(3)}，准确率 ${e.accuracy.toFixed(3)}，留出集 ${e.n_windows} 窗${e.flash_bytes ? `，模型 ${(e.flash_bytes / 1024).toFixed(1)} KB` : ""}${typeof e.agree_with_sklearn === "number" ? `，跟 sklearn 判决一致 ${(e.agree_with_sklearn * 100).toFixed(1)}%` : ""}${typeof e.agree_with_float === "number" ? `，跟 float 判决一致 ${(e.agree_with_float * 100).toFixed(1)}%` : ""}${e.quant_percentile != null ? `，量程取 ${e.quant_percentile} 百分位` : ""}`}>
                            <b>{e.macro_f1.toFixed(3)}</b>
                          </Tooltip>
                          {pc.map((c) => (
                            <Tooltip key={c.cls} title={`${c.cls}（端侧）：精确率 ${c.p.toFixed(2)} / 召回 ${c.r.toFixed(2)} / F1 ${c.f1.toFixed(2)}`}>
                              <Tag color={f1Color(c.f1)} style={{ marginInlineEnd: 0 }}>
                                {c.cls} {c.f1.toFixed(2)}
                              </Tag>
                            </Tooltip>
                          ))}
                        </Space>
                      );
                    },
                  },
                  {
                    title: (
                      <Tooltip title="训练集：这次喂了什么（每类多少、来自几天）。回放：训练完用这一版把训练集再预测一遍，对不上的段列出来，点进去看是标错了还是模型弱">
                        数据 · 回放
                      </Tooltip>
                    ),
                    width: 150,
                    render: (_, v: ModelVersion) => {
                      const m = metricsOf(v);
                      const ds = m?.dataset as DatasetStats | undefined;
                      const rv = m?.review as TrainReview | undefined;
                      if (!ds && !rv) return <span style={{ color: "#999" }}>—</span>;
                      const miss = rv?.by_kind?.["漏识别"] ?? 0;
                      const fp = (rv?.by_kind?.["误识别"] ?? 0) + (rv?.by_kind?.["未标注区报事件"] ?? 0);
                      return (
                        <a onClick={() => setReviewFor(v)} style={{ fontSize: 12 }}>
                          {ds && <div>{ds.rows.length} 类 · {ds.total_windows.toLocaleString()} 窗{ds.hints.length ? <Tag color="orange" style={{ marginLeft: 4 }}>{ds.hints.length} 提示</Tag> : null}</div>}
                          {rv ? (
                            <div>
                              {rv.n_segments} 段 · 错 {rv.n_wrong}
                              {miss ? <Tag color="red" style={{ marginLeft: 4, marginInlineEnd: 0 }}>漏 {miss}</Tag> : null}
                              {fp ? <Tag color="volcano" style={{ marginLeft: 4, marginInlineEnd: 0 }}>误 {fp}</Tag> : null}
                            </div>
                          ) : v.status === "done" ? <div style={{ color: "#999" }}>回放未跑</div> : null}
                        </a>
                      );
                    },
                  },
                  {
                    title: "所用数据集",
                    width: 225,
                    render: (_, v: ModelVersion) => {
                      const sp = specOf(v);
                      const extra = (sp.extra_datasets as unknown[] | undefined)?.length ?? 0;
                      const names = [sp.date as string, ...((sp.extra_datasets as { date: string }[] | undefined) ?? []).map((e) => e.date)];
                      const scopes = names.map((n) => (datasets ?? []).find((d) => d.name === n)?.scope);
                      const nHq = scopes.filter((x) => x === "seg_approved" || x === "pool").length;
                      const negs = negClassesOf(Object.values((sp.label_remap as Record<string, string> | undefined) ?? {}));
                      return (
                        <Popover
                          trigger="hover"
                          placement="left"
                          mouseEnterDelay={0.15}
                          overlayStyle={{ maxWidth: 500 }}
                          content={usedDatasetsTip(v)}
                        >
                          <div style={{ fontSize: 12, lineHeight: 1.5, cursor: "help" }}>
                            <Space size={4} wrap>
                              <span style={{ fontWeight: 500 }}>{(sp.date as string) ?? "-"}</span>
                              {extra > 0 && <Tag style={{ margin: 0 }}>+{extra} 份</Tag>}
                              {nHq === names.length && (
                                <Tag color="gold" style={{ margin: 0 }}>★ 高质量</Tag>
                              )}
                              {nHq > 0 && nHq < names.length && (
                                <Tag color="orange" style={{ margin: 0 }}>部分高质量 {nHq}/{names.length}</Tag>
                              )}
                            </Space>
                            {negs.length > 0 && (
                              <div style={{ marginTop: 3 }}>
                                <Tag color="lime" style={{ margin: 0, fontSize: 11 }}>负例挖掘：{negs.join(" / ")}</Tag>
                              </div>
                            )}
                            <div style={{ color: "#888", fontSize: 11, marginTop: 2 }}>
                              {v.created_at?.replace("T", " ").slice(5, 16)}
                            </div>
                          </div>
                        </Popover>
                      );
                    },
                  },
                  {
                    title: "操作",
                    width: 230,
                    render: (_, v: ModelVersion) => {
                      const busy = v.status === "queued" || v.status === "running";
                      return (
                        <Space size={0} wrap>
                          <Button size="small" type="link" onClick={() => setLogFor(v.id)}>
                            {busy ? "看进度" : "日志"}
                          </Button>
                          <Button size="small" type="link" onClick={() => setDetail(v)}>
                            详情
                          </Button>
                          {v.status === "done" && !!metricsOf(v)?.curves && (
                            <Tooltip title="看训练过程：CNN 的每轮 loss / 训练准确率（每折一条，虚线是最后全量重训），以及各折留出集的准确率和 macro-F1">
                              <Button size="small" type="link" onClick={() => setTrainCurveFor(v)}>
                                训练曲线
                              </Button>
                            </Tooltip>
                          )}
                          {v.status === "done" && v.model_path && (
                            <Tooltip
                              title={
                                v.listed
                                  ? "已启用：新建项目、批量预标注、模型对比的「版本」下拉里能选到它。停用后下拉里就不再出现（已经跑出来的结果不受影响）"
                                  : "启用后才会出现在新建项目、批量预标注、模型对比的「版本」下拉里。只影响下拉列表，不改 AI 服务的默认模型"
                              }
                            >
                              <Button
                                size="small"
                                type="link"
                                style={{ color: v.listed ? "#fa8c16" : "#52c41a", paddingInline: 4 }}
                                onClick={async () => {
                                  await setModelListed(v.id, !v.listed);
                                  message.success(v.listed ? `已停用训练记录 #${v.id}` : `已启用训练记录 #${v.id}，项目的版本下拉里可以选了`);
                                  qc.invalidateQueries({ queryKey: ["model-versions"] });
                                }}
                              >
                                {v.listed ? "停用" : "启用"}
                              </Button>
                            </Tooltip>
                          )}
                          {v.status === "done" && v.model_path && (v.model_type === "rf" || v.model_type === "cnn") && (
                            <Tooltip title="这一版剪到多小、F1 掉多少。rf 是棵数 × 深度的网格（不重训直接剪）；cnn 是各档 filters 的 int8 体积。看中哪一格直接按那个规格重训">
                              <Button size="small" type="link" onClick={() => setCurveFor(v)}>
                                体积曲线
                              </Button>
                            </Tooltip>
                          )}
                          {v.status === "done" && v.model_path && ["rf", "cnn", "xgb"].includes(v.model_type) && (
                            <Tooltip
                              title={
                                edgeOf(v)
                                  ? "已经导过端侧了。再点一次会重新导（模型没变的话结果一样）"
                                  : "转成板上那份 C，在留出集上算「端侧 F1」，并挂到端侧服务上。之后启用它，「端侧模型 · 板上 C」那组下拉里就能选、能跟稳定版v2 对比。要几十秒到一两分钟"
                              }
                            >
                              <Button
                                size="small"
                                type="link"
                                loading={exportingEdge === v.id}
                                disabled={exportingEdge != null && exportingEdge !== v.id}
                                onClick={async () => {
                                  setExportingEdge(v.id);
                                  try {
                                    const r = await exportModelEdge(v.id);
                                    const f1 = r.edge?.macro_f1;
                                    message.success(
                                      `端侧模型导好了（${r.tag}）${typeof f1 === "number" ? `，端侧 F1 ${f1.toFixed(3)}` : ""}` +
                                        (r.reloaded ? "，端侧服务已挂上" : `。${r.reload_error ?? ""}`),
                                      8,
                                    );
                                    qc.invalidateQueries({ queryKey: ["model-versions"] });
                                    qc.invalidateQueries({ queryKey: ["edge-models"] });
                                  } finally {
                                    setExportingEdge(null);
                                  }
                                }}
                              >
                                {edgeOf(v) ? "重导端侧" : "导出到端侧"}
                              </Button>
                            </Tooltip>
                          )}
                          {v.status === "done" && v.model_path && ["rf", "cnn", "xgb"].includes(v.model_type) && (
                            <Dropdown
                              trigger={["click"]}
                              disabled={(downloadingEdge != null && downloadingEdge !== v.id) || exportingEdge === v.id}
                              menu={{
                                items: [
                                  { key: "src", label: "源码包（内部，含日期戳）", title: "板上 C 源码 + 这版模型 + PC 命令行测试程序 + README，Linux 上 make test 就能跑" },
                                  { key: "lib", label: "编译库（保密，给外部，含日期戳）", title: "只有编译好的 .a + 头文件 + PC 验证工具，不含源码" },
                                  { type: "divider" },
                                  { key: "history", label: "历史导出记录（按日期归档）" },
                                ],
                                onClick: ({ key }) => {
                                  if (key === "history") {
                                    void openBundleHistory(v);
                                  } else {
                                    void oneClickEdgeBundle(v, key as EdgeBundleKind);
                                  }
                                },
                              }}
                            >
                              <Tooltip title="还没导出到端侧的会先自动导出">
                                <Button size="small" type="link" loading={downloadingEdge === v.id}>
                                  下载端侧包 ▾
                                </Button>
                              </Tooltip>
                            </Dropdown>
                          )}
                          {v.status === "done" && (
                            <Tooltip title="这次训练用到的原始 CSV + 标签 + 训练参数打成一个 zip（不含视频），拿去别处复现 / 重训">
                              <Button
                                size="small"
                                type="link"
                                loading={bundling === v.id}
                                onClick={async () => {
                                  setBundling(v.id);
                                  try {
                                    const r = await dataBundleInfo(v.id);
                                    const mb = r.bytes / 1024 / 1024;
                                    const sz = (m: number) => (m >= 1024 ? `${(m / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(m))} MB`);
                                    Modal.confirm({
                                      title: `导出训练数据 #${v.id}`,
                                      width: 560,
                                      okText: "开始下载",
                                      cancelText: "取消",
                                      content: (
                                        <div style={{ fontSize: 13 }}>
                                          <div>数据集：{r.datasets.join("、")}</div>
                                          <div>
                                            {r.n_segments} 段标签，{r.n_csv} 个原始 CSV（只有 CSV，不含视频）。下载下来约 {sz(mb * 0.17)}
                                            <span style={{ opacity: 0.6 }}>（CSV 解压后 {sz(mb)}；文本压得很小，实测约 1/6）</span>
                                          </div>
                                          <div style={{ opacity: 0.7 }}>边打包边下载，浏览器下载栏里看进度；里面有 README 说明怎么读</div>
                                          {r.missing.length > 0 && (
                                            <Alert style={{ marginTop: 8 }} type="warning" showIcon message="有些没装进来" description={r.missing.map((m) => <div key={m}>{m}</div>)} />
                                          )}
                                        </div>
                                      ),
                                      onOk: () => downloadDataBundle(v.id, r.token),
                                    });
                                  } finally {
                                    setBundling(null);
                                  }
                                }}
                              >
                                导出训练数据
                              </Button>
                            </Tooltip>
                          )}
                          {!busy && (
                            <Tooltip title="照这一版的数据集和配置再训一版新的（方向无关默认勾上），原来这版不动">
                              <Button size="small" type="link" onClick={() => retrainFrom(v)}>
                                再训一版
                              </Button>
                            </Tooltip>
                          )}
                          {v.status === "done" && v.model_path && (
                            <Popconfirm
                              title="把它换成 AI 服务的默认模型？"
                              description={
                                <span>
                                  会影响所有人：所有没指定版本的预标注都改用它；正在跑的推理会中断；
                                  AI 服务重启后回到配置里的默认模型。
                                  <br />
                                  <b>只是想在某个项目上试一下的话用「启用」就行</b>——启用后在新建项目、重跑预标注、
                                  模型对比的「版本」下拉里选「训练记录 #{v.id}」
                                </span>
                              }
                              onConfirm={async () => {
                                const r = await activateModel(v.id);
                                message.success(`已设为默认：${r.classes.join("/")}`);
                              }}
                            >
                              <Button size="small" type="link">
                                设为默认
                              </Button>
                            </Popconfirm>
                          )}
                          {/* 在跑的给「停止」，结束了的给「删除」。原来在跑的只有一个
                              灰掉的删除——而服务一重启，那些任务就永远是「训练中」，
                              删也删不掉、停也停不了（2026-09-23 就是这样） */}
                          {busy ? (
                            <Popconfirm
                              title={`停掉第 ${v.id} 版的训练？`}
                              description="整个训练进程一起停掉，停了之后可以删"
                              okButtonProps={{ danger: true }}
                              onConfirm={async () => {
                                await cancelModelVersion(v.id);
                                message.success("已停止");
                                qc.invalidateQueries({ queryKey: ["model-versions"] });
                              }}
                            >
                              <Button size="small" type="link" danger>
                                停止
                              </Button>
                            </Popconfirm>
                          ) : (
                            /* 删掉效果不好的那一版（二次弹窗确认；已交付刘工/对照基准会强警告防误删）。
                               正在用的那个算法服务会拒绝，原因原样显示 */
                            <Button size="small" type="link" danger onClick={() => confirmDeleteVersion(v)}>
                              删除
                            </Button>
                          )}
                        </Space>
                      );
                    },
                  },
                ]}
              />
            ),
          },
          {
            key: "deliveries",
            label: "端侧交付台账",
            children: <EdgeDeliveryLedger versions={versions || []} />,
          },
        ]}
      />

      <Modal
        title="导出训练数据集"
        open={exportOpen}
        onCancel={() => setExportOpen(false)}
        onOk={doExport}
        okText="导出"
        confirmLoading={exporting}
        okButtonProps={{ disabled: !name.trim() }}
        width={preview ? 920 : 520}
        footer={(_, { OkBtn, CancelBtn }) => (
          <>
            <Tooltip title="按上面的选项把数据挑一遍，只看统计（各类别多少段、多长、占比，跳过了多少），不导出">
              <Button onClick={doPreview} loading={previewing} style={{ float: "left" }}>
                预览统计
              </Button>
            </Tooltip>
            <CancelBtn />
            <OkBtn />
          </>
        )}
      >
        <Space direction="vertical" style={{ width: "100%" }}>
          <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
            把这段日期里的标注导成训练数据。人工纠正过的 AI 片段、人工新增的、从「疑似片段」里确认或
            改成别的类别的，都算数；标了「待定」的和采集掉数据的时段会挖掉。下面选按什么范围取。
          </Typography.Paragraph>
          {/* 标签 + 输入框占一行，两个次要操作另起一行。
              挤在一行里的话（弹窗只有 520 宽）标签会被压成竖排的「数 据 集 名」，
              右边那个还会溢出到框外去 */}
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Typography.Text style={{ whiteSpace: "nowrap" }}>数据集名</Typography.Text>
            <AutoComplete
              style={{ flex: 1, minWidth: 0 }}
              value={name}
              onChange={setName}
              placeholder="字母/数字/下划线"
              // 已有的名字列出来，调试时重导同一份直接选，不用照着抄
              options={(datasets ?? []).map((d) => ({ value: d.name }))}
              filterOption={(input: string, opt?: { value: string }) =>
                (opt?.value ?? "").toLowerCase().includes(input.toLowerCase())
              }
            />
          </div>
          <Space size={0} wrap>
            <Button size="small" type="link" onClick={() => setName(`ds_${dayjs().format("YYYYMMDD_HHmm")}`)}>
              换个新名字
            </Button>
            {/* 想覆盖上次那份是合理需求（同一套条件重导），但得是明说的——
                默认沿用的话，「训练记录」里引用着它的那条记录会指向新数据，
                而且一点痕迹都没有。点了之后下面那条黄字会说清会覆盖，
                所以按钮上不用再写一遍，省得这一行又撑开 */}
            {lastName && lastName !== name && (
              <Tooltip title={`上次导的是「${lastName}」，用同一个名字会原地覆盖那份数据`}>
                <Button size="small" type="link" onClick={() => setName(lastName)}>
                  沿用上次
                </Button>
              </Tooltip>
            )}
          </Space>
          {nameExists && (
            <Typography.Text type="warning" style={{ fontSize: 12 }}>
              已经有同名数据集了，导出会<strong>原地覆盖</strong>它。调试时重导同一份就是要这样；
              但「训练记录」里引用过它的话，那条记录指向的就不再是当初训练用的数据了。
            </Typography.Text>
          )}
          <Space>
            <Typography.Text>日期范围</Typography.Text>
            <DatePicker.RangePicker
              value={range}
              onChange={(v) => pickRange(v && v[0] && v[1] ? [v[0], v[1]] : null)}
              allowClear
            />
          </Space>
          <Space>
            <Typography.Text>项目</Typography.Text>
            <Select
              mode="multiple"
              allowClear
              placeholder="全部项目（可多选）"
              style={{ width: 420 }}
              maxTagCount="responsive"
              // 项目多了得能搜，光靠下拉翻找不现实
              showSearch
              optionFilterProp="label"
              value={projectIds}
              onChange={setProjectIds}
              options={(projects ?? []).map((p) => ({ value: p.id, label: p.name }))}
            />
          </Space>
          {!range && projectIds.length === 0 && (
            <Typography.Text type="warning" style={{ fontSize: 12 }}>
              日期和项目都没限制 = 导出全部标注。确实想要就继续，只是会比较大。
            </Typography.Text>
          )}
          {/* 人工复看很费时间，实际总是"这个任务只审了抓挠""那个审了一半"。
              等整份审完再用，数据集永远攒不起来——所以给一个按片段取的口子 */}
          <Radio.Group value={scope} onChange={(e) => setScope(e.target.value)} style={{ width: "100%" }}>
            <Space direction="vertical" size={4}>
              <Radio value="seg_approved">
                <Tooltip title="只要在「片段审核」里一条条审过、点了「通过」的片段——起止准、类别对、没混别的动作。量少但质量最高；待审和退回的都不导出（那段时间不参与训练，不会变成负样本）。通过之后又被人改过起止 / 类别的，会自动回到待审，不会混进来">
                  <span style={{ borderBottom: "1px dashed #bbb" }}>
                    <b>高质量：只要片段审核通过的</b>（推荐，你逐条把过关的）
                  </span>
                </Tooltip>
              </Radio>
              <Radio value="approved">
                <Tooltip title="整份取：这个任务里的片段全要，包括没人看过的纯 AI 片段。任务审核通过意味着「这一份整体认可」，所以不再逐条看确认状态。只审了一部分就提交的任务别用这一档——那几十条没确认的 AI 片段会跟着进训练集，等于拿模型自己的输出喂它自己">
                  <span style={{ borderBottom: "1px dashed #bbb" }}>
                    只用审核通过的任务（整份都算数，<b>含没人确认过的 AI 片段</b>）
                  </span>
                </Tooltip>
              </Radio>
              <Radio value="reviewed">
                <Tooltip title="不看任务状态，只挑出人确认过 / 改过 / 人工加的片段（包括从「疑似片段」确认上来的）。没人看过的纯 AI 片段不导出——它只是模型自己的输出，拿去训练就是自我强化。那段时间也不会被当成负样本：导出格式只提取被标注的区间，没标注的时间根本不进数据集">
                  <span style={{ borderBottom: "1px dashed #bbb" }}>
                    按片段取：人确认过的（审了一半也能用）
                  </span>
                </Tooltip>
              </Radio>
            </Space>
          </Radio.Group>
          {scope === "approved" && (
            <Checkbox checked={includeSubmitted} onChange={(e) => setIncludeSubmitted(e.target.checked)}>
              把「待审核」的任务也算进去（还没人复核，质量没保证）
            </Checkbox>
          )}
          {/* 分了互斥轨的项目（姿态 / 运动 / 行为可以同时标）：模型是单标签的，导出时得折成一个时刻一个标签 */}
          <Space wrap size={8}>
            <Tooltip title="分了互斥轨的项目里，卧 + 静止 + 舔前爪是同时标的三条。RF 这类模型一个窗口只要一个标签，所以按优先级折叠：高优先级轨盖住的时间从低优先级轨里挖掉（那几秒归「舔」，「卧」让开）。每段另带 tracks={轨: 同时在标什么}，以后训分轨模型不用重标。设备轨（颈圈松动）不参与折叠，单独放在 aux 里。没分轨的项目勾不勾一样">
              <Checkbox checked={flatten} onChange={(e) => setFlatten(e.target.checked)}>
                <span style={{ borderBottom: "1px dashed #bbb" }}>按互斥轨折叠成一个时刻一个标签</span>
              </Checkbox>
            </Tooltip>
            {flatten && (
              <Tooltip title="前面的赢。默认 行为 > 运动 > 姿态：具体行为最有信息量，姿态只在什么都没标时才出现">
                <Select
                  size="small"
                  mode="multiple"
                  style={{ minWidth: 260 }}
                  value={trackPriority}
                  onChange={(v) => setTrackPriority(v)}
                  placeholder="折叠优先级"
                  options={TRACKS.filter((t) => t.key !== "device").map((t) => ({ value: t.key, label: `${t.name}轨` }))}
                />
              </Tooltip>
            )}
            {!flatten && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                不折叠：各轨原样导，同一时刻会有几条，给分轨训练用；现有单标签训练读到的是重叠的窗口
              </Typography.Text>
            )}
          </Space>
          {preview && (
            <ExportPreview
              meta={preview}
              targets={reduceTargets}
              setTargets={setReduceTargets}
              factor={reduceFactor}
              setFactor={setReduceFactor}
            />
          )}
        </Space>
      </Modal>

      {/* 改完关掉就回到详情弹窗接着核对下一条；导出文件不会自动跟着变，
          得重新导一次——按钮上的说明写了 */}
      <AnnotationWorkspace
        task={wsTask}
        labels={wsLabels}
        initialSeekMs={wsSeekMs}
        initialSegId={wsSeg?.id ?? null}
        focusLabelIds={wsSeg ? [wsSeg.labelId] : undefined}
        jumpToFocus={!!wsSeg}
        hideCandidates
        datasetSegIds={activeDs ? dsItemIdSet : undefined}
        checkedSegIds={activeDs ? checkedItemIdSet : undefined}
        onToggleCheckedSeg={
          activeDs
            ? (itemId, checked) => {
                const ks = dsItemKeyById.get(itemId);
                if (ks && ks.length > 0) {
                  toggleCheckSegs(ks, checked);
                } else {
                  const dsName = activeDs.name;
                  qc.setQueryData(["dataset-segments", dsName], (old: typeof dsSegs) => {
                    if (!old) return old;
                    const gSet = new Set<number>(old.global_checked_item_ids ?? []);
                    if (checked) gSet.add(itemId);
                    else gSet.delete(itemId);
                    return { ...old, global_checked_item_ids: Array.from(gSet) };
                  });
                  checkChainRef.current = checkChainRef.current
                    .catch(() => {})
                    .then(() => globalCheckItems([itemId], checked, dsName));
                }
              }
            : undefined
        }
        readOnly={!(wsTask?.status === "IN_PROGRESS" && wsTask?.locked_by === userId)}
        onClaim={
          wsTask && wsTask.status !== "APPROVED"
            ? async () => {
                const t = await claimTask(wsTask.id);
                setWsTask(t);
              }
            : undefined
        }
        onClose={async () => {
          setWsTask(null);
          setWsSeg(null);
          setWsSeekMs(null);
          if (activeDs && (activeDs.conflicts?.length ?? 0) > 0) {
            try {
              const r = await syncDatasetConflicts(activeDs.name);
              if (r.resolved > 0) {
                message.success(`已自动同步：${r.resolved} 处类别冲突已修完并消除`);
                qc.invalidateQueries({ queryKey: ["train-datasets"] });
              }
            } catch { /* ignore */ }
          }
          if (activeDs) {
            await checkChainRef.current.catch(() => {});
            qc.invalidateQueries({ queryKey: ["dataset-segments", activeDs.name] });
          }
        }}
        onSubmitted={async () => {
          setWsTask(null);
          setWsSeg(null);
          setWsSeekMs(null);
          if (activeDs && (activeDs.conflicts?.length ?? 0) > 0) {
            try {
              const r = await syncDatasetConflicts(activeDs.name);
              if (r.resolved > 0) {
                message.success(`已自动同步：${r.resolved} 处类别冲突已修完并消除`);
                qc.invalidateQueries({ queryKey: ["train-datasets"] });
              }
            } catch { /* ignore */ }
          }
          if (activeDs) {
            await checkChainRef.current.catch(() => {});
            qc.invalidateQueries({ queryKey: ["dataset-segments", activeDs.name] });
          }
        }}
      />

      <Modal
        title={`提交训练 - ${trainFor?.name ?? ""}`}
        open={trainFor != null}
        onCancel={() => setTrainFor(null)}
        onOk={doTrain}
        okText="开始训练"
        confirmLoading={submitting}
        // 宽一点、分两栏：左边参数，右边一起训练 + 类别归并，一眼看完不用上下翻
        width={1240}
        style={{ top: 24 }}
      >
        {trainFor && (
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1.15fr)", gap: 24, alignItems: "start" }}>
          <Space direction="vertical" style={{ width: "100%" }}>
            <Typography.Text type="secondary">
              {trainFor.n_tasks} 个任务 / {trainFor.n_segments} 段 / {trainFor.total_hours} 小时
            </Typography.Text>
            <div style={{ border: `1px solid ${pipelineV2 ? "#7c5cff" : "rgba(128,128,128,.35)"}`, borderRadius: 8, padding: "8px 12px" }}>
              <Space wrap>
                <Checkbox checked={pipelineV2} onChange={(e) => { setPipelineV2(e.target.checked); if (e.target.checked) useV2Defaults(); }}>
                  <b>新版训练流程（推荐）</b>
                </Checkbox>
                <Tooltip title={
                  <div style={{ lineHeight: 1.7 }}>
                    按真实时间切窗口（不再把不连续的几段拼在一起）；短片段以它为中心、前后用真实数据补；
                    进食 / 饮水 / 甩身体这类像抓挠的先单独训、输出时再并回；最后按类别乘系数校准；
                    指标按（天, 项圈）分组交叉验证——同一只狗同一天不会两边都有，比老流程的分数低一些但更真实。
                    <br />固定 3 轴、方向无关、只训随机森林；产物照常能导出到端侧。
                  </div>
                }>
                  <QuestionCircleOutlined style={{ cursor: "help", opacity: 0.7 }} />
                </Tooltip>
                {pipelineV2 && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    推荐：训练采样率 20Hz、窗口 4 秒（{v2Window(hz)} 点）、20 棵 × 深 8
                    {(hz !== 20 || edgeTrees !== 20 || edgeDepth !== 8) && (
                      <Button size="small" type="link" onClick={useV2Defaults}>恢复推荐</Button>
                    )}
                  </Typography.Text>
                )}
              </Space>
              {pipelineV2 && (
                <div style={{ marginTop: 6, display: "grid", gap: 6 }}>
                  <Space wrap size={[8, 4]}>
                    <Tooltip title="3 轴 = 只用加速度（板子平时只开加速度计，省电）；6 轴 = 再加陀螺仪。#27 的数据上 6 轴按片段 F1 0.84 → 0.88（主要是甩头变好），抓挠差不多。上板的话板子要开陀螺仪，功耗会高">
                      <span style={{ borderBottom: "1px dashed #666", fontSize: 13 }}>传感器轴数</span>
                    </Tooltip>
                    <Radio.Group size="small" optionType="button" value={axes} onChange={(e) => setAxes(e.target.value)}
                      options={[{ value: 3, label: "3 轴（只用加速度）" }, { value: 6, label: "6 轴（加陀螺仪）" }]} />
                  </Space>
                  {(() => {
                    // 训练采样率比某份数据的原始采样率高：那份不往上插，整份跳过
                    const low = extraRows.filter((d) => (extraHz[d.name] ?? sourceHz) < hz - 0.5).map((d) => d.name);
                    if (sourceHz < hz - 0.5) low.unshift(trainFor.name);
                    const win = windowS != null ? Math.floor(windowS * hz + 1e-9) : v2Window(hz);
                    const boardNote = edgeSize && win > 64 ? (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        窗口 {win} 点：服务端推理没问题；要导到板上，板上的特征缓冲（TM_FEAT_MAX_T，现在 64 点）得跟着调大
                      </Typography.Text>
                    ) : null;
                    if (!low.length) return boardNote;
                    return (
                      <>
                        <Typography.Text type="warning" style={{ fontSize: 12 }}>
                          ⚠ {low.join("、")} 的原始采样率低于训练采样率 {hz}Hz：不往上插值（#27 的数据上插上去每次都更差），这次训练会整份跳过。
                          跳过它影响不大（20Hz 不用它跟 15.625Hz 用上它效果一样）
                        </Typography.Text>
                        {boardNote}
                      </>
                    );
                  })()}
                  <Space wrap size={[8, 4]}>
                    <Tooltip title="这几类训练时单独成一类，模型被迫学会它们跟抓挠的区别（进食、饮水低头有节奏，很像抓挠）；输出时概率并回它们归并到的那一类，最后还是 5 类。只能选这次被并进别的类的">
                      <span style={{ borderBottom: "1px dashed #666", fontSize: 13 }}>细分训练、合并输出</span>
                    </Tooltip>
                    <Select mode="multiple" size="small" style={{ minWidth: 260 }} placeholder="不细分"
                      value={fineEffective} onChange={(v) => setFineLabels(v)} maxTagCount="responsive"
                      options={fineOptions.map((n) => ({ value: n, label: `${n} → ${remapEdits[n]}` }))} />
                  </Space>
                  <Space wrap size={[8, 4]}>
                    <Tooltip title="各类的概率乘这个系数再取最大。老数据里抓挠被标成活动的不少，模型学得偏保守、次数少报；抓挠乘 2.5 让查全和查准接近，数出来的次数基本不偏（再大会多算抓挠时长）。1 = 不动。训完看 F1 悬停里 pool 那份的「抓挠按次数 查全 / 查准」，查全明显低就调大、查准明显低就调小">
                      <span style={{ borderBottom: "1px dashed #666", fontSize: 13 }}>输出校准</span>
                    </Tooltip>
                    {trainTargets.map((t) => (
                      <InputNumber key={t} size="small" min={0.2} max={5} step={0.1} style={{ width: 150 }} addonBefore={t}
                        value={classScale[t] ?? 1} onChange={(v) => setClassScale({ ...classScale, [t]: v ?? 1 })} />
                    ))}
                  </Space>
                  <Space wrap size={[8, 4]}>
                    <Tooltip title="不用重力绝对大小那 13 维特征（竖直分量 / 模长的均值、最小、最大、rms 和 sma）。每个项圈的加速度计校准不一样，静止时读数在 0.97~1.02g 之间，模型会学成「认项圈」：#29 里 imu13 摘下静放被判成活动。现在这批项圈上打开后未佩戴 F1 0.95 → 0.99；但老项圈（ds_old_0828）静放和睡觉只差在读数上，那份会变差。推理 / 端侧不用改">
                      <Checkbox checked={dropGravityLevel} onChange={(e) => setDropGravityLevel(e.target.checked)}>
                        <span style={{ borderBottom: "1px dashed #666", fontSize: 13 }}>不用重力绝对大小（去掉项圈校准差异）</span>
                      </Checkbox>
                    </Tooltip>
                  </Space>
                  <Space wrap size={[8, 4]}>
                    <Tooltip title="静止/休息 和 活动 按「身体动没动」分，不按人看视频的感觉分：4 秒窗口里加速度模长的标准差低于阈值算静止，否则算活动。只改标成这两类本身的窗口，进食 / 饮水 / 舔等细类不动。项圈上看，人标的站着不动的「活动」和「静止」是同一种信号，不改的话这两类怎么训都分不开。#29 上 0.005g：主数据集窗口准确率 0.84 → 0.95（150 棵 / 深 18）">
                      <Checkbox checked={stillMotionG != null} onChange={(e) => setStillMotionG(e.target.checked ? 0.005 : null)}>
                        <span style={{ borderBottom: "1px dashed #666", fontSize: 13 }}>静止 / 活动按动作强度分</span>
                      </Checkbox>
                    </Tooltip>
                    {stillMotionG != null && (
                      <InputNumber size="small" min={0.001} max={0.05} step={0.001} style={{ width: 170 }} addonBefore="阈值 g"
                        value={stillMotionG} onChange={(v) => setStillMotionG(v ?? 0.005)} />
                    )}
                  </Space>
                </div>
              )}
            </div>
            <Space>
              <Typography.Text>模型类型</Typography.Text>
              <Select
                style={{ width: 200 }}
                value={modelType}
                onChange={(v: string) => {
                  setModelType(v);
                  // 新版流程的端侧规格跟着模型走：XGBoost 50 轮 × 深 6（端侧紧凑编码深度最多 6），随机森林 20 棵 × 深 8
                  if (pipelineV2 && edgeSize) {
                    if (v === "xgb") { setEdgeTrees(50); setEdgeDepth(6); }
                    else if (v === "rf") { setEdgeTrees(20); setEdgeDepth(8); }
                  }
                }}
                // 新版流程（train_v2）只训随机森林、XGBoost 和端侧 1D-CNN（int8，带动作门）
                options={(pipelineV2 ? ["rf", "xgb", "cnn"] : MODEL_TYPES).map((m) => ({ value: m, label: MODEL_TYPE_LABEL[m] ?? m }))}
              />
              <Typography.Text>标签</Typography.Text>
              <Input style={{ width: 160 }} value={tag} onChange={(e) => setTag(e.target.value)} placeholder="可选" />
            </Space>
            <Space>
              <Typography.Text>原始采样率</Typography.Text>
              <Select
                style={{ width: 100 }}
                value={sourceHz}
                onChange={setSourceHz}
                options={[16, 25, 50, 100].map((v) => ({ value: v, label: `${v}Hz` }))}
              />
              <Tooltip title="端侧要跟项圈 IMU 的实际采样率一致。QMI8658 没有 16/25/50 档，原生是 31.25 Hz：选 31.25 就不用在固件里软件抽样（没有频率误差、功耗最低）。31.25 下窗口自动用 64 点 = 2.048 秒、步长 32 点 = 1.024 秒">
                <Typography.Text style={{ borderBottom: "1px dashed #666" }}>训练采样率</Typography.Text>
              </Tooltip>
              <Select
                style={{ width: 150 }}
                value={hz}
                onChange={setHz}
                popupMatchSelectWidth={false}
                options={[
                  { value: 16, label: "16Hz" },
                  { value: 20, label: "20Hz（新版默认）" },
                  { value: 25, label: "25Hz（标准 ODR）" },
                  { value: 26, label: "26Hz（LSM6DSO 原生）" },
                  { value: 28, label: "28Hz（3 轴实测最优）" },
                  { value: 30, label: "30Hz" },
                  { value: 15.625, label: "15.625Hz（31.25 二分频）" },
                  { value: 31.25, label: "31.25Hz（QMI8658 原生）" },
                  { value: 50, label: "50Hz" },
                ]}
              />
            </Space>
            {pipelineV2 && (
              <div style={{ padding: "8px 12px", borderRadius: 6, background: autoTuneEnabled ? "rgba(22,119,255,0.08)" : "rgba(255,255,255,0.03)", border: `1px solid ${autoTuneEnabled ? "rgba(22,119,255,0.35)" : "rgba(255,255,255,0.08)"}` }}>
                <Checkbox checked={autoTuneEnabled} onChange={(e) => setAutoTuneEnabled(e.target.checked)}>
                  <Tooltip title="开启后会在正式训练前用 RTX 5090 GPU 做两阶段快速寻优（先扫采样率，再扫窗口×步长），自动记录排行表并用最优组合直接完成正式训练。日常同硬件训练默认关闭即可。">
                    <span style={{ fontWeight: 500 }}>⚡ GPU 自动寻优（自动找最优采样率与窗口×步长，默认关闭）</span>
                  </Tooltip>
                </Checkbox>
                {autoTuneEnabled && (
                  <Space direction="vertical" size={8} style={{ width: "100%", marginTop: 8 }}>
                    <Space wrap size={8}>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>候选采样率</Typography.Text>
                      <Select
                        mode="multiple"
                        size="small"
                        style={{ minWidth: 260 }}
                        value={autoTuneHz}
                        onChange={setAutoTuneHz}
                        options={[16, 18, 20, 22, 25, 26, 28, 30].map((v) => ({ value: v, label: `${v}Hz` }))}
                      />
                    </Space>
                    <Space wrap size={8}>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>候选窗口×步长</Typography.Text>
                      <Select
                        mode="multiple"
                        size="small"
                        style={{ minWidth: 260 }}
                        value={autoTuneWS}
                        onChange={setAutoTuneWS}
                        options={[
                          { value: "2:0.5", label: "2s / 步0.5s" },
                          { value: "3:0.5", label: "3s / 步0.5s" },
                          { value: "4:0.5", label: "4s / 步0.5s" },
                          { value: "6:0.5", label: "6s / 步0.5s" },
                          { value: "6:1", label: "6s / 步1s" },
                          { value: "8:1", label: "8s / 步1s" },
                        ]}
                      />
                      <Radio.Group
                        size="small"
                        value={autoTuneMetric}
                        onChange={(e) => setAutoTuneMetric(e.target.value)}
                        options={[
                          { value: "focus_f1", label: "优化抓挠 F1" },
                          { value: "macro_f1", label: "优化 Macro F1" },
                        ]}
                        optionType="button"
                      />
                    </Space>
                  </Space>
                )}
              </div>
            )}
            {!pipelineV2 && (<>
            <Space>
              <Tooltip title="项圈上有陀螺仪就用 6 轴，只有加速度计就用 3 轴。选错的后果是单向的：端侧只有加速度计、却用 6 轴训，指标再好也代表不了端上的表现——那是拿一块板子上根本没有的信号在学。反过来（端上有陀螺仪却只用 3 轴训）只是浪费了一半信号，不会不准">
                <Typography.Text style={{ borderBottom: "1px dashed #666" }}>传感器轴数</Typography.Text>
              </Tooltip>
              <Radio.Group
                size="small"
                value={axes}
                onChange={(e) => setAxes(e.target.value)}
                options={[
                  { value: 3, label: "3 轴（只用加速度，默认）" },
                  { value: 6, label: "6 轴（加速度+陀螺仪）" },
                ]}
                optionType="button"
              />
            </Space>
            <Space>
              <Checkbox checked={orientFree} onChange={(e) => setOrientFree(e.target.checked)}>
                <Tooltip title="用户怎么戴都不限制，所以模型不该看佩戴方向。勾上后：输入换成跟方向无关的量（竖直/水平分量、模长、偏离重力的角度、jerk），正着戴、倒着戴、转个角度输入都一样；训练集每个窗口再加 2 份随机旋转（含窗口内的小幅滑动）。不勾就是老的输入（重力对齐 + 姿态角），佩戴方向一变判决会跟着变">
                  <span style={{ borderBottom: "1px dashed #666" }}>方向无关（怎么戴都识别，推荐）</span>
                </Tooltip>
              </Checkbox>
            </Space>
            <Space wrap>
              <Tooltip title="甩动、短促的抓挠这类一两秒的动作比训练窗口（默认 2 秒）还短：按片段切时整段被丢掉，按记录切时被前后别的片段多数投票吞掉——模型没见过甩动，一甩就判成抓挠。选上的类别：比窗口短的片段以事件为中心、带上前后真实的上下文补成一段，每个训练窗口都完整包含这次事件；上下文碰到别的类别的标注就截住，不够长用这段真实数据镜像补齐，不编造信号。比窗口长的片段不动">
                <span style={{ borderBottom: "1px dashed #666", fontSize: 13 }}>短促动作补齐</span>
              </Tooltip>
              <Select
                mode="multiple"
                size="small"
                allowClear
                style={{ width: 280 }}
                placeholder="不补（这次训练里没有短促动作类别）"
                value={shortEffective}
                onChange={(v) => setShortLabels(v)}
                options={shortOptions.map((t) => {
                  const c = shortCount(t);
                  const name = trainTargets.includes(t) ? t : `${t}（并进 ${remapEdits[t]}）`;
                  return { value: t, label: `${name} · ${c.short}/${c.n} 段短于 2 秒` };
                })}
                maxTagCount="responsive"
              />
              {shortLabels === null && shortEffective.length > 0 && (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  自动选了有比 2 秒短的片段的类别（{shortEffective.map((t) => `${t} ${shortCount(t).short} 段`).join("、")}）
                </Typography.Text>
              )}
            </Space>
            </>)}
            <Space>
              <Checkbox checked={edgeSize} onChange={(e) => setEdgeSize(e.target.checked)}>
                <Tooltip title="要上端侧（烧进项圈）就勾上。默认的模型是 200 棵不限深的树，几十 MB，板子上装不下。勾上之后：rf = 20 棵 × 深 10（约 100 KB），跟板上现在跑的 edge_rf_d10 同规格；cnn = filters 32/64/128（int8 约 35 KB）；xgb = 50 轮 × 深 6。要更小的，在后面填具体规格，或者训完看「体积曲线」挑">
                  <span style={{ borderBottom: "1px dashed #666" }}>端侧尺寸（要烧进项圈就勾）</span>
                </Tooltip>
              </Checkbox>
              {edgeSize && modelType === "cnn" && (
                <Space size={4}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>filters</Typography.Text>
                  <Input
                    size="small"
                    style={{ width: 120 }}
                    value={edgeFilters}
                    onChange={(e) => setEdgeFilters(e.target.value)}
                    placeholder="32,64,128"
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    三层卷积的通道数；空 = 32/64/128（int8 约 35 KB）。16/32/64 约 9 KB。cnn 会把含缺失值（蓝牙断联）的窗口丢掉
                  </Typography.Text>
                </Space>
              )}
              {edgeSize && modelType !== "cnn" && (
                <Space size={4}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>棵数</Typography.Text>
                  <InputNumber size="small" min={1} max={200} style={{ width: 70 }} value={edgeTrees} onChange={(v) => setEdgeTrees(v ?? null)} placeholder="20" />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>深度</Typography.Text>
                  <InputNumber size="small" min={2} max={30} style={{ width: 70 }} value={edgeDepth} onChange={(v) => setEdgeDepth(v ?? null)} placeholder="10" />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {modelType === "rf"
                      ? "空 = 20 棵 × 深 10（约 100 KB，板上 edge_rf_d10 同规格）；体积大致跟 棵数 × 2^深度 走"
                      : modelType === "xgb"
                        ? "空 = 50 轮 × 深 6"
                        : `${modelType} 用端侧那套超参（configs/ml_edge.yaml），能不能导到板上要看 algo_tinyml 支不支持这种模型`}
                  </Typography.Text>
                </Space>
              )}
            </Space>
            {!pipelineV2 && (<>
            {axes === 3 && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                只用加速度那三列训，陀螺仪整个丢掉。
                <b>只在项圈上没有陀螺仪时才该这么选</b>——不然等于白扔一半信号。
                3 轴的预处理产物单独存，跟 6 轴那版互不覆盖，两版可以并存对比。
              </Typography.Text>
            )}
            <Checkbox checked={skipSyn} onChange={(e) => setSkipSyn(e.target.checked)}>
              跳过合成数据（只训练纯标注那一版，快一些）
            </Checkbox>
            <Space wrap>
              <Tooltip title="只砍训练集的窗口，验证集不动，指标还是在原分布上算的。砍数据会丢多样性——先看上一版的「训练集」统计和「回放」，确认少的类别是量少不是标错，再开这个对比一版">
                <span style={{ cursor: "help" }}>类别均衡</span>
              </Tooltip>
              <Select
                size="small"
                style={{ width: 300 }}
                value={balance.startsWith("cap:") ? "cap" : balance}
                onChange={(v) => setBalance(v === "cap" ? "cap:2000" : v)}
                options={[
                  { value: "none", label: "不动（默认，靠类别权重补）" },
                  { value: "min", label: "多的类砍到跟最少的一样多" },
                  { value: "cap", label: "每类最多 N 个窗口" },
                ]}
              />
              {balance.startsWith("cap:") && (
                <InputNumber
                  size="small" min={100} step={100}
                  value={Number(balance.slice(4)) || 2000}
                  onChange={(v) => setBalance(`cap:${v ?? 2000}`)}
                  addonAfter="窗"
                />
              )}
            </Space>

            </>)}
            {/* ── 数据处理 / 模型参数 ─────────────────────────────── */}
            <Divider style={{ margin: "4px 0" }} orientation="left" plain>数据处理 / 模型参数（不填用默认）</Divider>
            <Space wrap size={[12, 6]}>
              <Tooltip title={`一个窗口多长。短促动作（抓挠一两秒）窗口太长会被别的动作冲淡；状态类（睡觉 / 未佩戴）窗口长一点更稳。不填按采样率自动：${autoWin(hz, 2)} 秒（${Math.round(autoWin(hz, 2) * hz)} 点）`}>
                <span style={{ borderBottom: "1px dashed #666" }}>时间窗口</span>
              </Tooltip>
              <InputNumber size="small" min={0.5} max={20} step={0.256} value={windowS} onChange={(v) => setWindowS(v ?? null)}
                placeholder={pipelineV2 ? `自动 ${(v2Window(hz) / hz).toFixed(2)}` : `自动 ${autoWin(hz, 2)}`} addonAfter="秒" style={{ width: 150 }} />
              <Tooltip title={`窗口每次往前挪多少。越小窗口越多（训练慢、相邻窗口很像），一般取窗口的一半。不填按采样率自动：${autoWin(hz, 1)} 秒`}>
                <span style={{ borderBottom: "1px dashed #666" }}>滑动步长</span>
              </Tooltip>
              <InputNumber size="small" min={0.1} max={20} step={0.128} value={strideS} onChange={(v) => setStrideS(v ?? null)}
                placeholder={pipelineV2 ? "自动 1" : `自动 ${autoWin(hz, 1)}`} addonAfter="秒" style={{ width: 150 }} />
              {(windowS != null || strideS != null) && (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  = {Math.round((windowS ?? autoWin(hz, 2)) * hz)} 点 / 步 {Math.round((strideS ?? autoWin(hz, 1)) * hz)} 点
                  {windowS != null && <Button size="small" type="link" onClick={() => { setWindowS(null); setStrideS(null); }}>恢复自动</Button>}
                </Typography.Text>
              )}
            </Space>
            {!pipelineV2 && (
            <Space wrap size={[12, 6]}>
              <Tooltip title="一个窗口里混了两种动作时，这个窗口算哪一类。多数投票 = 占时间多的那类（默认）；窗口中心 = 窗口正中那一刻的标签，短促动作在窗口边上时不会被吞掉，但标签噪声大一点">
                <span style={{ borderBottom: "1px dashed #666" }}>窗口标签</span>
              </Tooltip>
              <Segmented size="small" value={labelMode} onChange={(v) => setLabelMode(v as "majority" | "center")}
                options={[{ value: "majority", label: "多数投票（默认）" }, { value: "center", label: "窗口中心" }]} />
            </Space>
            )}
            {modelType !== "cnn" && (
              <Space wrap size={[12, 6]}>
                <Tooltip title="树模型的超参。不填用默认（随机森林 200 棵、不限深、叶子最少 1 个样本）。勾了「端侧尺寸」时棵数 / 深度以上面端侧那两格为准，这里只改叶子和特征。验证集远低于训练集（过拟合）时把「叶子最少样本」调大（5~20）">
                  <span style={{ borderBottom: "1px dashed #666" }}>模型参数</span>
                </Tooltip>
                {!edgeSize && (
                  <>
                    <InputNumber size="small" min={10} max={2000} step={50} value={modelParams.n_estimators ?? null}
                      onChange={(v) => setModelParams({ ...modelParams, n_estimators: v ?? null })} placeholder="默认" addonBefore="棵数" style={{ width: 150 }} />
                    <InputNumber size="small" min={2} max={100} value={modelParams.max_depth ?? null}
                      onChange={(v) => setModelParams({ ...modelParams, max_depth: v ?? null })} placeholder="不限" addonBefore="最大深度" style={{ width: 170 }} />
                  </>
                )}
                <InputNumber size="small" min={1} max={500} value={modelParams.min_samples_leaf ?? null}
                  onChange={(v) => setModelParams({ ...modelParams, min_samples_leaf: v ?? null })} placeholder="1" addonBefore="叶子最少样本" style={{ width: 180 }} />
                <Select size="small" style={{ width: 200 }} allowClear placeholder="每次分裂看的特征：默认 sqrt"
                  value={modelParams.max_features ?? undefined} onChange={(v) => setModelParams({ ...modelParams, max_features: v ?? null })}
                  options={[{ value: "sqrt", label: "特征：sqrt（默认）" }, { value: "log2", label: "特征：log2（更随机）" }, { value: "0.5", label: "特征：一半" }]} />
              </Space>
            )}
          </Space>
          <Space direction="vertical" style={{ width: "100%" }}>
            {/* ── 一起训练的其它数据集 ──────────────────────────────
                单独一份常常训不了：按片段取只收人确认过的片段，而没人会去
                确认「活动」「睡觉」，整份只有正样本，分类器没有可对比的负类 */}
            <Divider style={{ margin: "4px 0" }} />
            <Space align="start" wrap>
              <Typography.Text>一起训练</Typography.Text>
              <Select
                mode="multiple"
                allowClear
                style={{ minWidth: 380 }}
                placeholder="再挑几份数据集合并训练（可不选）"
                value={extraDs}
                onChange={setExtraDs}
                options={(datasets ?? [])
                  .filter((d) => d.name !== trainFor.name)
                  .map((d) => ({
                    value: d.name,
                    label: `${d.name}（${d.n_segments} 段 / ${d.total_hours} 小时）`,
                  }))}
              />
            </Space>
            {extraRows.length > 0 && (
              <Space wrap size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>各自的原始采样率：</Typography.Text>
                {extraRows.map((d) => (
                  <Space key={d.name} size={4}>
                    <Typography.Text style={{ fontSize: 12 }}>{d.name}</Typography.Text>
                    <Select
                      size="small"
                      style={{ width: 84 }}
                      value={extraHz[d.name] ?? sourceHz}
                      onChange={(v) => setExtraHz((m) => ({ ...m, [d.name]: v }))}
                      options={[16, 25, 50, 100].map((v) => ({ value: v, label: `${v}Hz` }))}
                    />
                  </Space>
                ))}
              </Space>
            )}
            {pipelineV2 && extraRows.length > 0 && (
              <div style={{ display: "grid", gap: 4 }}>
                <Tooltip title="老数据有的类别标得粗：比如 ds_old_0811_0827 的「活动」大多是两次抓挠之间的空隙（平均 2.7 秒），当成活动教给模型，模型就会把抓挠认成活动。这里选上的类别，这份数据里就不进训练（只在新版流程里生效）。训完看 F1 悬停里 pool 那份的分数有没有变好">
                  <Typography.Text type="secondary" style={{ fontSize: 12, borderBottom: "1px dashed #666", width: "fit-content" }}>各自不用的类别（可不选）：</Typography.Text>
                </Tooltip>
                {extraRows.map((d) => (
                  <Space key={d.name} size={4}>
                    <Typography.Text style={{ fontSize: 12, minWidth: 130, display: "inline-block" }}>{d.name}</Typography.Text>
                    <Select
                      mode="multiple"
                      size="small"
                      allowClear
                      style={{ minWidth: 220 }}
                      placeholder="全都用"
                      value={extraExclude[d.name] ?? []}
                      onChange={(v) => setExtraExclude((m) => ({ ...m, [d.name]: v }))}
                      options={trainTargets.map((t) => ({ value: t, label: t }))}
                    />
                  </Space>
                ))}
              </div>
            )}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              「按片段取」的数据集只收人确认过的片段，而没人会去确认「活动」「睡觉」——
              整份可能只有正样本，分类器没有可对比的负类。掺上带状态标签的老批次再训。
              <b>老批次多半是 16Hz 导出的，新的 NAS 原始数据是 50Hz</b>，各报各的，
              别一刀切，不然会按错的采样率重采样。
            </Typography.Text>

            {/* ── 类别归并 ──────────────────────────────────────────
                两个用处：细类太少就并进兄弟类别；不训的行为折进「活动」当负样本。
                后者是必须的——remap 表对不上名字的类别会被静默丢掉 */}
            {trainCats.length > 0 && (
              <>
                <Divider style={{ margin: "4px 0" }} />
                <Space style={{ justifyContent: "space-between", width: "100%" }}>
                  <Typography.Text>类别归并（可不改）</Typography.Text>
                  <Space size={4}>
                    <Tooltip title={`把这次数据里的 ${NEG_GROUPS.join(" / ")}（带部位的细类并进大类，比如「舔-后肢」→ 舔）各自设成一类，不并进「活动」，端侧尺寸关掉（这是服务端用的模型）。训出来就是负例挖掘模型：项目批量预标注勾「只补负例片段」时选它。标注员补了舔 / 啃 / 蹭的数据，再点一次重训就把新类别带上。别的类别不动`}>
                      <Button size="small" onClick={() => {
                        const hit: string[] = [];
                        setRemapEdits((m) => {
                          const next = { ...m };
                          for (const c of trainCats) {
                            const g = negGroupOf(c.name);
                            if (g) {
                              next[c.name] = g;
                              if (!hit.includes(g)) hit.push(g);
                            }
                          }
                          return next;
                        });
                        setEdgeSize(false);
                        setTimeout(() => {
                          if (hit.length) message.success(`已设成负例挖掘模型：${hit.join(" / ")} 各自成一类（端侧尺寸已关）`);
                          else message.warning(`这次数据里没有 ${NEG_GROUPS.join(" / ")} 这些类别，先在「一起训练的数据集」里加上（比如 pub_vehkaoja2022）`);
                        }, 0);
                      }}>设成负例挖掘模型</Button>
                    </Tooltip>
                    <Tooltip title={`段数少于 ${MIN_SEGMENTS} 或不到 1 分钟、又是「自成一类」的细类，并进上一级（上一级加起来还不够就再往上）。并完还能逐行改`}>
                      <Button size="small" onClick={mergeSmall}>太少的细类并进上一级</Button>
                    </Tooltip>
                  </Space>
                </Space>
                <Table<TrainRow>
                  rowKey="key"
                  size="small"
                  pagination={false}
                  scroll={{ y: 260 }}
                  dataSource={trainTree}
                  columns={[
                    {
                      title: "这次数据里的类别（点 + 看细类）", dataIndex: "name", width: 200,
                      render: (v: string, c) =>
                        c.isGroup ? (
                          <Typography.Text strong>{v}（{c.children?.length} 个细类）</Typography.Text>
                        ) : (
                          <Tag color={labelColor(v.split("-")[0])}>{v}</Tag>
                        ),
                    },
                    {
                      title: "份量", width: 120,
                      // **段数少和时长短是两回事，都得标。** 未佩戴 2 段 / 7197 秒：
                      // 按时长看很充足，可训练是按片段分组切分的——1 段进训练、1 段整个
                      // 进验证，模型只见过一次不戴项圈的样子，验证那段全认成了静止，
                      // 召回 0（2026-09-23 第一次跑通的那一版）
                      render: (_, c) => {
                        const fewSeg = c.n < MIN_SEGMENTS;
                        const short = c.sec < 60;
                        const text = (
                          <Typography.Text type={fewSeg || short ? "warning" : undefined} style={{ fontSize: 12 }}>
                            {c.n} 段 / {fmtSecs(c.sec)}
                          </Typography.Text>
                        );
                        if (!fewSeg && !short) return text;
                        return (
                          <Tooltip
                            title={
                              fewSeg
                                ? `只有 ${c.n} 段。训练按片段分组切分：一两段进训练、剩下的整段进验证——模型只见过这一类的一两个样子，时长再长也没用，验证结果基本看运气。并进别的类别，或者先攒够段数`
                                : "不到一分钟，切成窗口没几个，这一类训不出来。并进兄弟类别，或者先攒够份量"
                            }
                          >
                            {text}
                          </Tooltip>
                        );
                      },
                    },
                    {
                      title: "训练时算作", width: 210,
                      render: (_, c) => c.isGroup ? (
                        <Select
                          size="small"
                          showSearch
                          style={{ width: 195 }}
                          placeholder="整组一起设…"
                          value={null}
                          // 大类这一行不存值：选了就把底下每一行都改成它
                          onChange={(v: string) => setRemapEdits((m) => {
                            const next = { ...m };
                            for (const k of c.children ?? []) {
                              next[k.name] = v === DROP ? "" : v === KEEP_EACH ? k.name : v;
                            }
                            return next;
                          })}
                          options={[
                            { value: c.name, label: `整组并成「${c.name}」一类` },
                            { value: KEEP_EACH, label: "整组各自成一类" },
                            ...(remap?.classes ?? []).filter((v) => v !== c.name).map((v) => ({ value: v, label: `整组算作 ${v}` })),
                            { value: DROP, label: "整组不参与训练" },
                          ]}
                        />
                      ) : (
                        <Select
                          size="small"
                          allowClear
                          showSearch
                          style={{ width: 195 }}
                          placeholder="不参与训练"
                          value={remapEdits[c.name] || undefined}
                          // DROP 是"不参与训练"的哨兵值，存进去是空字符串——
                          // 空字符串当不了 Select 的 value（antd 会当成"没选"，
                          // 于是选项永远选不中、看着像没生效）
                          onChange={(v) => setRemapEdits((m) => ({ ...m, [c.name]: v === DROP || v == null ? "" : v }))}
                          options={dedupeOpts([
                            // 上级排最前（近的在前）：细类最常见的去处就是并进上级
                            // （舔-大腿内侧 → 舔-大腿 → 舔），以前它们夹在一长串兄弟里得翻
                            ...c.chain.slice(0, -1).reverse().map((u) => ({ value: u, label: `并进上级 ${u}` })),
                            // 然后是自成一类：**这就是「识别出是什么抓挠」的做法**，
                            // 选了它这一类就是一个独立的训练类别
                            { value: c.name, label: `${c.name}（自成一类）` },
                            // 再是默认那几类（活动/睡觉/抓挠），把不训的行为折进去当负样本
                            ...(remap?.classes ?? [])
                              .filter((v) => v !== c.name)
                              .map((v) => ({ value: v, label: v })),
                            // 同批数据里的别的类别，用来把太少的细类并进兄弟
                            ...trainCats
                              .filter((o) => o.name !== c.name && !(remap?.classes ?? []).includes(o.name))
                              .map((o) => ({ value: o.name, label: `并进 ${o.name}` })),
                            // **「不参与训练」得是一个真选项。** 原来它只是 placeholder，
                            // 想清空只能去点那个悬停才出现的小 ✕——没人找得到，而
                            // "这一类干脆不要"恰恰是常用操作（份量太少、这次不训它）
                            { value: DROP, label: "不参与训练（丢掉这些样本）" },
                          ])}
                        />
                      ),
                    },
                    {
                      title: "", width: 110,
                      render: (_, c) => {
                        if (c.isGroup) {
                          // 大类那一行：底下几行要丢、各算作几类，一眼看完不用展开
                          const kids = c.children ?? [];
                          const dropped = kids.filter((k) => !finalOf(k.name)).length;
                          const n = new Set(kids.map((k) => finalOf(k.name)).filter(Boolean)).size;
                          return (
                            <Typography.Text type={dropped ? "danger" : "secondary"} style={{ fontSize: 12 }}>
                              {n ? `→ ${n} 类` : ""}{dropped ? ` ${dropped} 行丢掉` : ""}
                            </Typography.Text>
                          );
                        }
                        const cls = finalOf(c.name);
                        // 留空 = 不参与训练，那些样本会被丢掉。**必须说出来**，
                        // 不然人以为数据都进去了（以前就是只在训练日志里打一句）
                        if (!cls) {
                          return (
                            <Tooltip title="这一类的样本不会进训练集。要留下就在左边选一个——自成一类，或者并进别的类别">
                              <Tag color="red">会被丢掉</Tag>
                            </Tooltip>
                          );
                        }
                        if (cls === c.name) {
                          return <Tag color="green">独立一类</Tag>;
                        }
                        return <Typography.Text type="secondary" style={{ fontSize: 12 }}>→ {cls}</Typography.Text>;
                      },
                    },
                  ]}
                />
                {/* 最终会训出哪几类——这是提交前最该确认的一件事。
                    少于两类根本训不了：分类器要有东西可比 */}
                <Alert
                  type={trainTargets.length < 2 ? "error" : "info"}
                  showIcon
                  message={
                    trainTargets.length < 2
                      ? `这样只会训出 ${trainTargets.length} 个类别，分类器没东西可比，训不了`
                      : `这次会训出 ${trainTargets.length} 个类别`
                  }
                  description={
                    <Space wrap size={4}>
                      {trainTargets.map((t) => {
                        // 归并之后这一类一共多少段。单看每一行不够：几行各 2 段的并在一起可能就够了
                        const n = trainCats.filter((c) => remapEdits[c.name] === t).reduce((a, c) => a + c.n, 0);
                        return (
                          <Tooltip
                            key={t}
                            title={n < MIN_SEGMENTS ? `一共只有 ${n} 段——验证结果不可信，这一类的 F1 别当真` : `${n} 段`}
                          >
                            <Tag color={n < MIN_SEGMENTS ? "warning" : labelColor(t.split("-")[0])}>
                              {t}{n < MIN_SEGMENTS ? `（仅 ${n} 段）` : ""}
                            </Tag>
                          </Tooltip>
                        );
                      })}
                      {trainTargets.length < 2 && (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          　在「一起训练」里掺上带「活动」「睡觉」的老批次，或者把几个类别拆成独立的
                        </Typography.Text>
                      )}
                    </Space>
                  }
                />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  <b>想识别出「是什么抓挠」，就把「抓挠-头颈耳」「抓挠-躯干」各选「自成一类」</b>——
                  它们就会变成独立的训练类别，模型不只说这是抓挠，还说是哪种。代价是每一类都要够份量，
                  几十秒的那种训不出来，不如并进兄弟类别。
                  <br />
                  这张表只在训练时生效，<b>不动 NAS 上的导出</b>，同一份数据集可以换着配反复试。
                  {remap?.available === false && `　拿不到默认的重映射表（${remap.error}），所以没有预填，要自己每一行都选。`}
                </Typography.Text>
              </>
            )}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              训练在 AI 服务那台机器上跑，几十分钟到几小时不等，可以关掉页面。回来在「训练记录」里看结果。
            </Typography.Text>
          </Space>
          </div>
        )}
      </Modal>

      <TrainLogModal
        versionId={logFor}
        onClose={() => setLogFor(null)}
        onFinished={() => qc.invalidateQueries({ queryKey: ["model-versions"] })}
      />

      <SizeCurveModal
        versionId={curveFor?.id ?? null}
        modelType={curveFor?.model_type ?? "rf"}
        cached={(curveFor && (metricsOf(curveFor)?.size_curve as SizeCurve | undefined)) || null}
        onClose={() => {
          qc.invalidateQueries({ queryKey: ["model-versions"] });
          setCurveFor(null);
        }}
        onRetrain={(spec) => {
          // 带着这一格的规格打开训练弹窗：同一份数据集、同样的轴数/采样率/归并表，只换尺寸
          if (!curveFor) return;
          const sp = specOf(curveFor);
          const ds = (datasets ?? []).find((d) => d.name === sp.date);
          if (!ds) {
            message.warning(`数据集「${String(sp.date)}」已经不在了，没法按它重训`);
            return;
          }
          openTrain(ds);
          setModelType(curveFor.model_type);
          setEdgeSize(true);
          if (typeof sp.axes === "number") setAxes(sp.axes);
          setOrientFree(sp.channel_mode === "inv");
          setEdgeTrees(spec.edge_trees ?? null);
          setEdgeDepth(spec.edge_depth ?? null);
          setEdgeFilters(spec.edge_filters ? spec.edge_filters.join(",") : "");
          qc.invalidateQueries({ queryKey: ["model-versions"] });
          setCurveFor(null);
          message.info(
            spec.edge_filters
              ? `已按 filters ${spec.edge_filters.join("/")} 填好，确认后提交`
              : `已按 ${spec.edge_trees} 棵 × 深 ${spec.edge_depth} 填好，确认后提交`,
          );
        }}
      />

      <TrainCurvesModal
        open={trainCurveFor != null}
        title={trainCurveFor ? `#${trainCurveFor.id} ${trainCurveFor.model_version ?? ""}` : ""}
        curves={trainCurveFor ? ((metricsOf(trainCurveFor)?.curves as TrainCurves | undefined) ?? null) : null}
        onClose={() => setTrainCurveFor(null)}
      />

      <TrainReviewModal
        versionId={reviewFor?.id ?? null}
        title={`数据 · 回放 · 训练记录 #${reviewFor?.id ?? ""}${reviewFor?.model_version ? `（${reviewFor.model_version}）` : ""}`}
        stats={(reviewFor && (metricsOf(reviewFor)?.dataset as DatasetStats | undefined)) || null}
        review={(reviewFor && (metricsOf(reviewFor)?.review as TrainReview | undefined)) || null}
        diag={(reviewFor && (metricsOf(reviewFor) as TrainDiag | undefined)) || null}
        modelDone={reviewFor?.status === "done"}
        onClose={() => setReviewFor(null)}
        onRefresh={() => void qc.invalidateQueries({ queryKey: ["model-versions"] })}
      />

      <Modal title={`训练详情 #${detail?.id ?? ""}`} open={detail != null} onCancel={() => setDetail(null)} footer={null} width={720}>
        <Modal
        open={!!noteModal}
        title={noteModal ? `编辑备注 · #${noteModal.id} ${noteModal.model_version || ""}` : "编辑备注"}
        okText="保存"
        cancelText="取消"
        confirmLoading={savingNote}
        onOk={saveNote}
        onCancel={() => setNoteModal(null)}
        destroyOnClose
      >
        <Input.TextArea
          rows={4}
          value={noteDraft}
          onChange={(e) => setNoteDraft(e.target.value)}
          placeholder="记录这个模型的定位、测试集表现、上板耗时/耗电、适用芯片等关键信息（鼠标悬停在训练记录标签上即可看到）"
        />
      </Modal>
      {detail && (
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="状态">
              <Tag color={STATUS_META[detail.status].color}>{STATUS_META[detail.status].label}</Tag>
            </Descriptions.Item>
            <Descriptions.Item label="模型路径">{detail.model_path || "-"}</Descriptions.Item>
            {/* 效果放最前面：点进详情最想知道的就是"这一版到底怎么样"，
                原来是一坨原始 JSON，得自己在里面找 per_class */}
            {perClassOf(detail).length > 0 && (
              <Descriptions.Item label="各类效果">
                <Table
                  size="small"
                  rowKey="cls"
                  pagination={false}
                  dataSource={perClassOf(detail)}
                  columns={[
                    { title: "类别", dataIndex: "cls" },
                    { title: "精确率", dataIndex: "p", render: (x: number) => x.toFixed(3) },
                    { title: "召回", dataIndex: "r", render: (x: number) => x.toFixed(3) },
                    {
                      title: "F1", dataIndex: "f1",
                      render: (x: number) => <Tag color={f1Color(x)}>{x.toFixed(3)}</Tag>,
                    },
                  ]}
                />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  准确率 {(Number(metricsOf(detail)?.accuracy) || 0).toFixed(3)}，
                  macro-F1 {(f1Of(detail) ?? 0).toFixed(3)}。
                  精确率低 = 报出来的里面混了别的类别；召回低 = 这一类很多没报出来。
                </Typography.Text>
              </Descriptions.Item>
            )}
            {edgeOf(detail) && (
              <Descriptions.Item label={detail.model_type === "cnn" ? "float32 vs int8（端侧）" : "服务器 vs 端侧 C"}>
                {/* 同一个模型两种跑法并排：左边是训练机上的数，右边是板上那份 C 跑出来的。
                    差太多就是导出/量化有问题，不是模型的问题 */}
                {(() => {
                  const e = edgeOf(detail)!;
                  const srv = Object.fromEntries(perClassOf(detail).map((c) => [c.cls, c]));
                  const rows = Object.entries(e.per_class ?? {}).map(([cls, m]) => ({
                    cls,
                    sp: srv[cls]?.p, sr: srv[cls]?.r, sf: srv[cls]?.f1,
                    ep: m.precision ?? 0, er: m.recall ?? 0, ef: m["f1-score"] ?? 0,
                  }));
                  const leftName = detail.model_type === "cnn" ? "float32（训练机）" : "sklearn（训练机）";
                  const rightName = detail.model_type === "cnn" ? "int8（板上 C）" : "板上 C（float32 特征 · 量化叶子）";
                  const diff = (a?: number, b?: number) =>
                    a == null || b == null ? "-" : (
                      <span style={{ color: b - a < -0.03 ? "#f5222d" : b - a > 0.03 ? "#52c41a" : "#888" }}>
                        {b - a >= 0 ? "+" : ""}{(b - a).toFixed(3)}
                      </span>
                    );
                  return (
                    <>
                      <Table
                        size="small"
                        rowKey="cls"
                        pagination={false}
                        dataSource={rows}
                        columns={[
                          { title: "类别", dataIndex: "cls", width: 110 },
                          {
                            title: leftName, children: [
                              { title: "P", dataIndex: "sp", width: 64, render: (x?: number) => x?.toFixed(3) ?? "-" },
                              { title: "R", dataIndex: "sr", width: 64, render: (x?: number) => x?.toFixed(3) ?? "-" },
                              { title: "F1", dataIndex: "sf", width: 70, render: (x?: number) => x == null ? "-" : <Tag color={f1Color(x)}>{x.toFixed(3)}</Tag> },
                            ],
                          },
                          {
                            title: rightName, children: [
                              { title: "P", dataIndex: "ep", width: 64, render: (x: number) => x.toFixed(3) },
                              { title: "R", dataIndex: "er", width: 64, render: (x: number) => x.toFixed(3) },
                              { title: "F1", dataIndex: "ef", width: 70, render: (x: number) => <Tag color={f1Color(x)}>{x.toFixed(3)}</Tag> },
                            ],
                          },
                          { title: "F1 差", width: 70, render: (_, r) => diff(r.sf, r.ef) },
                        ]}
                      />
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        macro-F1：{leftName} {(f1Of(detail) ?? 0).toFixed(3)} → {rightName} {e.macro_f1.toFixed(3)}
                        （{diff(f1Of(detail) ?? undefined, e.macro_f1)}）
                        {typeof e.agree_with_float === "number" && `；逐窗口判决一致 ${(e.agree_with_float * 100).toFixed(1)}%`}
                        {typeof e.agree_with_sklearn === "number" && `；逐窗口判决一致 ${(e.agree_with_sklearn * 100).toFixed(1)}%`}
                        {e.quant_percentile != null && `；量程取 ${e.quant_percentile} 百分位`}
                        {e.split && `；留出集 ${e.split} ${e.n_windows} 窗`}
                        。差在 ±0.03 内是正常的量化/实现差异；红的是端侧明显掉了，先查导出不是查模型。
                      </Typography.Text>
                    </>
                  );
                })()}
              </Descriptions.Item>
            )}
            <Descriptions.Item label="训练设置">
              {(() => {
                const sp = specOf(detail);
                const remap = (sp.label_remap as Record<string, string> | undefined) ?? {};
                const targets = [...new Set(Object.values(remap))];
                return (
                  <Space direction="vertical" size={2}>
                    <span>
                      {(sp.date as string) ?? "-"}
                      {((sp.extra_datasets as { date: string }[] | undefined) ?? []).map((e) => ` + ${e.date}`).join("")}
                    </span>
                    <span>
                      {Number(sp.axes) === 3 ? "3 轴（只用加速度）" : "6 轴（加速度+陀螺仪）"} ·
                      {sp.channel_mode === "inv" ? " 方向无关 ·" : ""}
                      原始 {String(sp.source_hz ?? "-")}Hz → 训练 {String(sp.hz ?? "-")}Hz · {detail.model_type}
                      {sp.skip_syn ? " · 跳过合成数据" : ""}
                    </span>
                    {targets.length > 0 && (
                      <span>
                        训练类别：{targets.map((t) => <Tag key={t}>{t}</Tag>)}
                      </span>
                    )}
                  </Space>
                );
              })()}
            </Descriptions.Item>
            <Descriptions.Item label="原始参数 / 指标">
              {/* 原样的 JSON 留着排查用，但收起来——不该是人第一眼看到的东西 */}
              <details>
                <summary style={{ cursor: "pointer" }}>展开</summary>
                <pre style={{ margin: 0, whiteSpace: "pre-wrap", fontSize: 12 }}>{detail.dataset_spec}</pre>
                <pre style={{ margin: "8px 0 0", whiteSpace: "pre-wrap", fontSize: 12 }}>{detail.metrics || "-"}</pre>
              </details>
            </Descriptions.Item>
            {(() => {
              type AutoTuneTrial = { hz: number; window_s: number; stride_s: number; focus_f1: number; focus_p?: number; focus_r?: number; macro_f1: number; flash_kb?: number; ram_kb?: number; sec?: number };
              let at: {
                best?: AutoTuneTrial;
                trials?: AutoTuneTrial[];
                elapsed_sec?: number;
              } | null = null;
              try {
                at = detail.metrics ? JSON.parse(detail.metrics)?.auto_tune ?? null : null;
              } catch { /* ignore */ }
              if (!at?.trials?.length) return null;
              return (
                <Descriptions.Item label="⚡ GPU 自动寻优">
                  <Space direction="vertical" size={6} style={{ width: "100%" }}>
                    {at.best && (
                      <Typography.Text style={{ fontSize: 12 }}>
                        胜出组合：<Tag color="blue">{at.best.hz}Hz · {at.best.window_s}s / 步{at.best.stride_s}s</Tag>
                        抓挠 F1 <b>{(at.best.focus_f1 * 100).toFixed(2)}%</b> · Macro F1 <b>{(at.best.macro_f1 * 100).toFixed(2)}%</b>
                        {at.best.flash_kb ? ` · Flash≈${at.best.flash_kb}KB` : ""}
                        {at.elapsed_sec ? `（耗时 ${at.elapsed_sec}s）` : ""}
                      </Typography.Text>
                    )}
                    <Table<AutoTuneTrial>
                      size="small"
                      pagination={false}
                      rowKey={(r) => `${r.hz}-${r.window_s}-${r.stride_s}`}
                      dataSource={at.trials}
                      columns={[
                        { title: "采样率", dataIndex: "hz", render: (v: number) => `${v}Hz`, width: 70 },
                        { title: "窗口/步长", render: (_: unknown, r) => `${r.window_s}s / ${r.stride_s}s`, width: 100 },
                        { title: "抓挠 F1", dataIndex: "focus_f1", render: (v: number) => <b>{(v * 100).toFixed(2)}%</b>, width: 85 },
                        { title: "Macro F1", dataIndex: "macro_f1", render: (v: number) => `${(v * 100).toFixed(2)}%`, width: 85 },
                        { title: "Flash/RAM", render: (_: unknown, r) => r.flash_kb ? `${r.flash_kb}KB / ${r.ram_kb ?? "-"}KB` : "-", width: 115 },
                      ]}
                    />
                  </Space>
                </Descriptions.Item>
              );
            })()}
            {edgeOf(detail)?.footprint && (
              <Descriptions.Item label="端侧资源占用">
                <EdgeFootprint
                  fp={edgeOf(detail)!.footprint!}
                  onDownload={(kind) => downloadEdgeBundle(detail.id, edgeZipName(detail, kind), kind, savedPostParamsFor(detail))}
                />
              </Descriptions.Item>
            )}
            {detail.error && (
              <Descriptions.Item label="错误">
                <Typography.Text type="danger">{detail.error}</Typography.Text>
              </Descriptions.Item>
            )}
          </Descriptions>
        )}
      </Modal>

      {/* 类别统计。段数看不出份量——一段睡觉半小时和一段抓挠 2 秒都算"1 段"，
          按段数排和按时长排能得出完全相反的结论。判断均不均衡只能看时长。 */}
      <Modal
        open={statsFor !== null}
        onCancel={() => setStatsFor(null)}
        title={
          statsFor?.length
            ? `类别统计 · ${statsFor.length} 份数据集`
            : "类别统计 · 全部数据集"
        }
        footer={null}
        width={900}
      >
        {stats && (
          <>
            <Space wrap style={{ marginBottom: 12 }}>
              <Typography.Text>
                合计 <strong>{stats.total_hours}</strong> 小时 / {stats.total_segments} 段，
                来自 {stats.datasets.length} 份数据集
              </Typography.Text>
              {stats.missing.length > 0 && (
                <Typography.Text type="danger">
                  {stats.missing.length} 份读不到导出文件：{stats.missing.join("、")}
                </Typography.Text>
              )}
            </Space>
            <Table
              rowKey="label"
              size="small"
              loading={loadingStats}
              pagination={false}
              dataSource={stats.rows}
              scroll={{ y: 420 }}
              // 展开看细类。**大类够不等于细类够**：抓挠 1125 秒占 94%，
              // 看着很充足，可摊开可能某个部位只有几十秒，根本训不出二级。
              // 老数据集回不出细类，那种行就不给展开箭头。
              // 字段叫 sub_labels 不叫 children：后者会被 Table 当成树形子行
              // 自动展开，跟这里的明细表叠成两份
              expandable={{
                rowExpandable: (r) => (r.sub_labels?.length ?? 0) > 0,
                expandedRowRender: (r) => (
                  <Table
                    rowKey="label"
                    size="small"
                    pagination={false}
                    showHeader={false}
                    dataSource={r.sub_labels ?? []}
                    columns={[
                      {
                        title: "细类", width: 140,
                        render: (_, k) =>
                          k.is_root_only
                            ? <Typography.Text type="secondary">{k.label}</Typography.Text>
                            : <Tag color={labelColor(r.label)}>{k.label}</Tag>,
                      },
                      { title: "段数", dataIndex: "n_segments", width: 80,
                        render: (v: number) => `${v} 段` },
                      {
                        title: "时长", width: 110,
                        render: (_, k) =>
                          fmtSecs(k.seconds),
                      },
                      {
                        title: "占本类", width: 200,
                        render: (_, k) => (
                          <Space size={6}>
                            <div style={{ width: 100, height: 6, background: "rgba(128,128,128,.25)", borderRadius: 3 }}>
                              <div style={{
                                width: `${Math.max(k.pct_in_parent, 0.5)}%`, height: "100%", borderRadius: 3,
                                background: labelColor(r.label) ?? "#1677ff",
                              }} />
                            </div>
                            <span style={{ fontSize: 12 }}>{k.pct_in_parent}%</span>
                          </Space>
                        ),
                      },
                      {
                        title: "各数据集贡献",
                        render: (_, k) => (
                          <Space size={4} wrap>
                            {Object.entries(k.by_dataset).map(([n, sec]) => (
                              <Tooltip key={n} title={`${n}：${fmtSecs(sec)}`}>
                                <Tag>{n.replace(/^ds_/, "")} {fmtSecs(sec)}</Tag>
                              </Tooltip>
                            ))}
                          </Space>
                        ),
                      },
                    ]}
                  />
                ),
              }}
              columns={[
                {
                  title: "类别", dataIndex: "label", width: 160,
                  // 有几个细类直接写在大类旁边——不展开也该知道这个大类是不是
                  // 一整块，还是摊在好几个部位上
                  render: (v: string, r) => (
                    <Space size={4}>
                      <Tag color={labelColor(v)}>{v}</Tag>
                      {(r.sub_labels?.filter((k) => !k.is_root_only).length ?? 0) > 0 && (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {r.sub_labels!.filter((k) => !k.is_root_only).length} 个细类
                        </Typography.Text>
                      )}
                    </Space>
                  ),
                },
                { title: "段数", dataIndex: "n_segments", width: 80,
                  sorter: (a, b) => a.n_segments - b.n_segments },
                {
                  title: "时长", width: 110,
                  sorter: (a, b) => a.seconds - b.seconds,
                  render: (_, r) =>
                    fmtSecs(r.seconds),
                },
                {
                  title: "占比", width: 200,
                  sorter: (a, b) => a.pct - b.pct,
                  // 数字之外再画一条，比例悬殊时（睡觉 70% vs 抓挠 0.3%）
                  // 一眼就看出来，不用在小数点后面数零
                  render: (_, r) => (
                    <Space size={6}>
                      <div style={{ width: 100, height: 8, background: "rgba(128,128,128,.25)", borderRadius: 4 }}>
                        <div style={{
                          width: `${Math.max(r.pct, 0.5)}%`, height: "100%", borderRadius: 4,
                          background: labelColor(r.label) ?? "#1677ff",
                        }} />
                      </div>
                      <span>{r.pct}%</span>
                    </Space>
                  ),
                },
                {
                  title: "各数据集贡献",
                  render: (_, r) => (
                    <Space size={4} wrap>
                      {Object.entries(r.by_dataset).map(([n, sec]) => (
                        <Tooltip key={n} title={`${n}：${fmtSecs(sec)}`}>
                          <Tag>{n.replace(/^ds_/, "")} {fmtSecs(sec)}</Tag>
                        </Tooltip>
                      ))}
                    </Space>
                  ),
                },
              ]}
            />
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10 }}>
              点左边的箭头**展开看细类**——大类够不等于细类够：抓挠总时长很长，摊到
              头颈耳/躯干/肩胸上可能某一类只有几十秒，那就训不出二级标签，只能先当一类用。
              「X（未细分）」是只标到大类、没往下点的那部分。
              <br />
              「各数据集贡献」能看出某个类别是不是只有某一批数据里有——只有一份贡献的类别，
              模型很可能只是记住了那一批的场地/设备，换个场地就不认了。
            </Typography.Paragraph>
          </>
        )}
      </Modal>
      <Modal
        title={bundleHistoryVer ? `端侧包历史导出记录 · #${bundleHistoryVer.id}（${`train${bundleHistoryVer.algo_job_id}`}）` : "端侧包历史导出记录"}
        open={!!bundleHistoryVer}
        width={860}
        onCancel={() => setBundleHistoryVer(null)}
        footer={null}
      >
        <Table
          rowKey="filename"
          size="small"
          loading={bundleHistoryLoading}
          pagination={false}
          locale={{ emptyText: "还没有归档记录（以后每次点「下载端侧包」会自动按年月日时分归档在这里）" }}
          dataSource={bundleHistoryList}
          columns={[
            { title: "导出时间", dataIndex: "created_at", width: 155 },
            {
              title: "类型",
              dataIndex: "kind",
              width: 72,
              render: (k: string) => <Tag color={k === "lib" ? "purple" : "blue"} style={{ margin: 0 }}>{k === "lib" ? "编译库" : "源码包"}</Tag>,
            },
            {
              title: "文件名（含年月日时分）",
              dataIndex: "filename",
              render: (fn: string, r: EdgeBundleRecord) => (
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>{fn}</div>
                  <div style={{ fontSize: 11, opacity: 0.65 }}>
                    {(r.size_bytes / 1024).toFixed(1)} KB · sha256: {r.sha256}
                  </div>
                </div>
              ),
            },
            {
              title: "版本说明 / 备注",
              width: 240,
              render: (_: unknown, r: EdgeBundleRecord) => (
                <Space.Compact size="small" style={{ width: "100%" }}>
                  <Input
                    placeholder="例：1s步长+长FIFO，已发刘工"
                    value={editingBundleNote[r.filename] ?? ""}
                    onChange={(e) => setEditingBundleNote((prev) => ({ ...prev, [r.filename]: e.target.value }))}
                  />
                  <Button
                    onClick={async () => {
                      if (!bundleHistoryVer) return;
                      await updateEdgeBundleNote(bundleHistoryVer.id, r.filename, editingBundleNote[r.filename] ?? "");
                      message.success("备注已保存");
                    }}
                  >
                    存
                  </Button>
                </Space.Compact>
              ),
            },
            {
              title: "操作",
              width: 90,
              render: (_: unknown, r: EdgeBundleRecord) => (
                <Button
                  size="small"
                  type="primary"
                  onClick={() => bundleHistoryVer && void downloadArchivedEdgeBundle(bundleHistoryVer.id, r.filename)}
                >
                  重下
                </Button>
              ),
            },
          ]}
        />
      </Modal>
    </div>
  );
}


/** 导出弹窗里的「预览统计」：这批数据导出来会是什么样——各类别多少段、多长、占比，跳过 / 挖掉了多少 */
function ExportPreview({
  meta, targets, setTargets, factor, setFactor,
}: {
  meta: TrainDataset;
  targets: Record<string, number>;
  setTargets: (t: Record<string, number>) => void;
  factor: number;
  setFactor: (f: number) => void;
}) {
  const secs = meta.label_seconds ?? {};
  const flat = Object.keys({ ...meta.labels, ...secs })
    .map((k) => ({ label: k, n: meta.labels[k] ?? 0, sec: secs[k] ?? 0, depth: 1 }))
    .sort((a, b) => b.sec - a.sec || b.n - a.n);
  // 按**减量前**的树显示：滑块的上限是原来有多少。先只看大类，点开再看细类。
  // 老后端没有树，退回平铺
  const tree = meta.label_tree_before ?? meta.label_tree;
  const roots: LabelTreeNode[] = tree ?? flat;
  // 每个大类留多少：滑块定的，没拖过就是全留
  const keepOf = (r: LabelTreeNode) => Math.min(targets[r.label] ?? r.sec, r.sec);
  type Row = LabelTreeNode & { key: string; ratio: number; isRoot: boolean; children?: Row[] };
  // 细类按所属大类的保留比例估：抽的时候是按段随机抽，各细类大致同比例减少
  const keyed = (ns: LabelTreeNode[], ratio: number | null, pre = ""): Row[] =>
    ns.map((n) => {
      const r = ratio ?? (n.sec ? keepOf(n) / n.sec : 1);
      return {
        ...n,
        key: `${pre}/${n.label}`,
        ratio: r,
        isRoot: ratio == null,
        ...(n.children ? { children: keyed(n.children, r, `${pre}/${n.label}`) } : {}),
      } as Row;
    });
  const rows = keyed(roots, null);
  const total = roots.reduce((n, r) => n + keepOf(r), 0);
  // 不均衡倍数按大类、按留下来的算：拖滑块时跟着变
  const kept = roots.map(keepOf).filter((v) => v > 0).sort((a, b) => b - a);
  const ratio = kept.length > 1 ? kept[0] / kept[kept.length - 1] : null;
  const changed = roots.some((r) => keepOf(r) < r.sec - 0.5);

  // 自动：每个大类都不超过「大类时长中位数」的 N 倍。摆一遍，人再拖着调
  const autoBalance = () => {
    const v = roots.map((r) => r.sec).filter((x) => x > 0).sort((a, b) => a - b);
    if (!v.length) return;
    const med = v[Math.floor((v.length - 1) / 2)];
    const cap = med * factor;
    setTargets(Object.fromEntries(roots.filter((r) => r.sec > cap).map((r) => [r.label, Math.round(cap)])));
  };

  return (
    <div style={{ borderTop: "1px solid rgba(128,128,128,.3)", paddingTop: 8 }}>
      <Typography.Text strong>预览（没有导出）</Typography.Text>
      <Typography.Paragraph style={{ fontSize: 12, margin: "4px 0 8px", lineHeight: 1.8 }}>
        <b>{meta.n_tasks}</b> 个任务 · 留下 <b>{fmtSecs(total)}</b>
        {changed && <Typography.Text type="secondary">（原 {fmtSecs(roots.reduce((n, r) => n + r.sec, 0))}）</Typography.Text>}
        {ratio != null && (
          <>
            {" "}· 最多的类别是最少的 <b style={{ color: ratio > 20 ? "#ff4d4f" : undefined }}>{ratio.toFixed(0)}</b> 倍
            {ratio > 20 ? "（很不均衡：把多的往左拖，或训练时勾「类别均衡」）" : ""}
          </>
        )}
        <br />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {meta.n_untouched_skipped ? `跳过没人看过的 AI 片段 ${meta.n_untouched_skipped} 段；` : ""}
          {meta.n_unapproved_skipped ? `没在片段审核里通过的 ${meta.n_unapproved_skipped} 段没导出；` : ""}
          {meta.n_uncertain_excluded ? `待定挖掉 ${meta.n_uncertain_excluded} 段；` : ""}
          {meta.missing_excluded_min ? `掉数据挖掉 ${meta.missing_excluded_min} 分钟；` : ""}
          {meta.n_label_conflicts ? `类别冲突 ${meta.n_label_conflicts} 处（挖掉 ${meta.label_conflict_excluded_sec ?? 0} 秒，要回工作台改）；` : ""}
          {meta.flattened_sec ? `互斥轨折叠让出 ${fmtSecs(meta.flattened_sec)}；` : ""}
        </Typography.Text>
      </Typography.Paragraph>
      {tree && (
        <Space wrap size={8} style={{ marginBottom: 6 }}>
          <Tooltip title="拖「保留」那一列的滑块，决定每个大类导出多少。导出时按段随机抽到这个量：同一批数据每次抽到的是同一些段，摊在所有狗、所有天上；抽掉的段不导出，不会变成负样本。只能往少了拖——少的类别要补，训练时勾「类别均衡」">
            <span style={{ borderBottom: "1px dashed #bbb", fontSize: 12 }}>数据量调整</span>
          </Tooltip>
          {/* 说明文字放在框外：放进 addonBefore 的话把输入框挤得只剩几像素，数字根本看不见 */}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>自动：每类不超过中位数的</Typography.Text>
          <InputNumber
            size="small"
            min={0.5}
            max={100}
            step={0.5}
            value={factor}
            onChange={(v) => setFactor(v ?? 3)}
            addonAfter="倍"
            style={{ width: 110 }}
          />
          <Button size="small" onClick={autoBalance}>自动摆一遍</Button>
          {changed && <Button size="small" type="link" onClick={() => setTargets({})}>全部恢复</Button>}
        </Space>
      )}
      <Table<Row>
        size="small"
        rowKey="key"
        pagination={false}
        scroll={{ y: 360 }}
        dataSource={rows}
        columns={[
          { title: tree ? "类别（点 + 看细类）" : "类别", dataIndex: "label", width: 190 },
          {
            title: "段数", width: 90, align: "right" as const,
            render: (_, r) => (r.ratio < 1 ? `≈${Math.round(r.n * r.ratio)} / ${r.n}` : r.n),
          },
          {
            title: "保留（拖动或填分钟）", width: 380,
            render: (_, r) => {
              if (!r.isRoot || !tree) {
                return (
                  <Typography.Text type={r.ratio < 1 ? "secondary" : undefined} style={{ fontSize: 12 }}>
                    {r.ratio < 1 ? `≈${fmtSecs(r.sec * r.ratio)} / ${fmtSecs(r.sec)}` : fmtSecs(r.sec)}
                  </Typography.Text>
                );
              }
              const keep = keepOf(r);
              const reduced = keep < r.sec - 0.5;
              // **对数刻度**：700 小时的类别要留几十分钟，线性滑块上那只是最左边 0.1% 的一个点，
              // 根本拖不细。对数下 1 分钟 / 10 分钟 / 1 小时 / 10 小时 间距一样
              const lo = Math.log(Math.min(60, r.sec));
              const hi = Math.log(Math.max(r.sec, 1));
              const toPos = (sec: number) => (hi > lo ? Math.round(((Math.log(Math.max(sec, 1)) - lo) / (hi - lo)) * 1000) : 1000);
              const fromPos = (v: number) => (v >= 1000 ? r.sec : Math.exp(lo + ((hi - lo) * v) / 1000));
              // 拖出来的数取个整：到分钟或到 10 分钟，不然是 37 分 13 秒这种
              const tidy = (sec: number) => (sec >= r.sec - 0.5 ? r.sec : sec >= 3600 ? Math.round(sec / 600) * 600 : Math.max(60, Math.round(sec / 60) * 60));
              const set = (sec: number) => setTargets({ ...targets, [r.label]: Math.min(r.sec, Math.max(0, sec)) });
              return (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Slider
                    style={{ flex: 1, margin: "4px 0", minWidth: 90 }}
                    min={0}
                    max={1000}
                    value={toPos(keep)}
                    tooltip={{ formatter: (v) => fmtSecs(tidy(fromPos(v ?? 0))) }}
                    onChange={(v: number) => set(tidy(fromPos(v)))}
                  />
                  {/* 想要精确值就直接填分钟数 */}
                  <InputNumber
                    size="small"
                    min={0}
                    max={Math.ceil(r.sec / 60)}
                    precision={0}
                    value={Math.round(keep / 60)}
                    onChange={(v) => v != null && set(v * 60)}
                    addonAfter="分"
                    style={{ width: 110 }}
                  />
                  {/* 分钟数大了不好读（888 分），旁边换算成小时；百分比放悬停里 */}
                  <Tooltip title={reduced ? `留原来的 ${Math.max(0.1, Math.round((keep / r.sec) * 1000) / 10)}%` : "全部保留"}>
                    <Typography.Text type={reduced ? undefined : "secondary"} style={{ fontSize: 12, width: 84, textAlign: "right", whiteSpace: "nowrap" }}>
                      {reduced ? fmtSecs(keep) : "全留"}
                    </Typography.Text>
                  </Tooltip>
                </div>
              );
            },
          },
          {
            title: "占比（按时长）",
            render: (_, r) => {
              const p = total ? ((r.sec * r.ratio) / total) * 100 : 0;
              return (
                <Progress
                  percent={Math.round(p * 10) / 10}
                  size="small"
                  format={() => (p > 0 && p < 0.1 ? "<0.1%" : `${p.toFixed(1)}%`)}
                />
              );
            },
          },
        ]}
      />
      {meta.warnings?.length > 0 && (
        <details style={{ marginTop: 6, fontSize: 12 }}>
          <summary style={{ cursor: "pointer" }}>提示 {meta.warnings.length} 条</summary>
          {meta.warnings.map((w, i) => (
            <div key={i}>{w}</div>
          ))}
        </details>
      )}
    </div>
  );
}
