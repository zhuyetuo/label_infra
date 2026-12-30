import { useThemeStore } from "@/stores/themeStore";
import { VideoHealthTag, getProjectVideoHealth, type ProjectHealth } from "@/components/VideoHealthTag";
import {
  segDedupeProject,
  segSmartCleanCancel,
  segSmartCleanProgress,
  segSmartCleanScanGet,
  segSmartCleanScanNow,
  segSmartCleanStart,
  type SmartCleanProgress,
  type SmartCleanScan,
} from "@/api/segReview";
import PrivacyMaskPanel from "@/components/PrivacyMaskPanel";
import { PRIVACY_MASK } from "@/config/features";
import dayjs from "dayjs";
import { useEffect, useMemo, useRef, useState } from "react";
import InferModeHelp from "@/components/InferModeHelp";
import { currentName, descendantIds } from "@/utils/labelTree";
import { loadLastViewed, loadViewed, markViewed } from "@/utils/viewedTasks";
import { buildLabelTotals, loadSummaryFlat, saveSummaryFlat } from "@/utils/labelSummary";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Collapse,
  DatePicker,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Radio,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useReturnedSegments } from "@/hooks/useReturnedSegments";
import { unapprove } from "@/api/reviews";
import {
  assignProject,
  createProject,
  deleteProject,
  getProjectsStaleCheck,
  syncAndPrelabelProject,
  type StaleProjectsResp,
  getAutoDailyProject,
  updateAutoDailyProject,
  runAutoDailyProject,
  type AutoDailyDashboard,
  type AutoDailyDayInfo,
  deleteProgress,
  type DeleteProgress,
  splitProjectByDate,
  unsplitProject,
  getProjectPrelabelHistory,
  cancelProjectPrelabel,
  getProjectPrelabelStatus,
  getCamSlots,
  getProjectLabelTemplate,
  getCandidateSources,
  purgeCandidates,
  listProjects,
  listRelabeledSegments,
  revertRelabeledSegment,
  type RelabeledSegmentItem,
  startProjectPrelabel,
  updateProject,
  type PrelabelProgress,
  type PrelabelRun,
} from "@/api/projects";
import {
  bulkCreateTasks,
  claimAllTasks,
  claimTask,
  createTask,
  deleteTask,
  deleteTasksBatch,
  editAgain,
  getApprovalsInRange,
  getLabelFocus,
  getLabelReview,
  setLabelFocus,
  listTasksByIds,
  listTasksLite,
  listTasks,
  releaseAllTasks,
  releaseTask,
  reopenTask,
} from "@/api/tasks";
import { getSavedBool, getSavedText, saveBool, saveText } from "@/utils/persistedSize";
import { poolSummary } from "@/api/dataPool";
import { defaultTemplateId } from "@/utils/defaultTemplate";
import { usePersistedSort } from "@/utils/persistedSort";
import { useResizableColumns } from "@/utils/resizableColumns";
import { listLabels } from "@/api/labels";
import SeekReviewGrid from "@/components/SeekReviewGrid";
import ProjectPhraseSearch from "@/components/ProjectPhraseSearch";
import { applyLabelTemplate, listLabelTemplates } from "@/api/labelTemplates";
import { listSamples } from "@/api/samples";
import { listUsers } from "@/api/users";
import { listDogs, type Dog } from "@/api/dogs";
import AnnotationWorkspace from "@/components/AnnotationWorkspace";
import ResizableTable from "@/components/ResizableTable";
import { useAuthStore } from "@/stores/authStore";
import { imuOf, sortImuKeys } from "@/utils/imuOf";
import { CandKindTags, ImuTag } from "@/components/TaskRowTags";
import { SPOT_KIND, type SpotKind } from "@/utils/candReason";
import { formatDuration, sampleDisplayName } from "@/utils/sampleName";
import { UserTag } from "@/utils/roleTag";
import { archTagOfModelPath, hintOf, modeLabelOf, withArchPrefix, type InferMode } from "@/utils/inferMode";
import { INFER_SELECT_PROPS, useInferModes } from "@/hooks/useInferModes";

// 上次用的预标注版本：用惯哪个就默认哪个，省得每次重选
const PRELABEL_MODE_KEY = "smart-label:prelabel-mode";
const CREATE_MODE_KEY = "smart-label:create-infer-mode";
const CREATE_AUX_KEY = "smart-label:create-aux-infer-modes-v3"; // v3：默认跟「每日自动建项」同一套主+辅，旧的空选择作废
// 辅补漏默认组合（没手动改过时用）：训练#83 + 默认 RF，都用「稳定版v2·抓挠严格」
const DEFAULT_AUX_MODES = ["srv:train83@viterbi_strict", "viterbi_strict"];
const DEFAULT_PRIMARY_MODE = "srv:train60@viterbi_strict";
const DEFAULT_TEMPLATE_ID = 3;
// 新建项目时上次选的标签模板：一段时间里建的项目基本都套同一个模板，
// 每次都要从下拉里重新找一遍很烦。存 "none" 表示上次是特意清掉不套的。
const CREATE_TEMPLATE_KEY = "smart-label:create-template-id";
// 大模型看视频找动作上次用的哪家哪个模型，"provider|model"
const SEEK_LLM_KEY = "smart-label:seek-llm";

// 「连已经有 AI 片段的也重跑」也记住：换了模型想全量刷新时，每个项目都要重勾
// 一遍太烦，而这个选择在一轮刷新里通常是一致的
const PRELABEL_OVERWRITE_KEY = "smart-label:prelabel-overwrite";
const PRELABEL_KEEP_HUMAN_KEY = "smart-label:prelabel-keep-human";
const PRELABEL_NEG_ONLY_KEY = "smart-label:prelabel-neg-only";
const ASSIGN_USER_KEY = "smart-label:assign-user";
// 没选过时的默认版本。稳定版v2 是现在实际在用的那个
const DEFAULT_INFER_MODE: InferMode = "viterbi";
import { useUrlTask } from "@/utils/urlTask";
import { listLlmProviders } from "@/api/llmProviders";
import { poolAdd, poolRemove } from "@/api/dataPool";
import {
  cancelVisionIndex,
  getProjectsJobsStatus,
  getVisionIndexStatus,
  pauseVisionIndex,
  resumeVisionIndex,
  startVisionIndex,
  type VisionIndexProgress,
} from "@/api/projects";
import {
  cancelVisionSeek,
  pauseVisionSeek,
  resumeVisionSeek,
  getVisionSeekStatus,
  startVisionSeek,
  getVisionSeekFound,
  type SeekFound,
  type VisionSeekProgress,
} from "@/api/projects";
import { ROLE_META, TASK_STATUS_META, TASK_TYPE_LABEL, TaskStatusTag } from "@/utils/taskStatus";
import type { LabelDefinition, Project, Task, TaskStatus } from "@/types";

interface FormValues {
  name: string;
  description?: string;
  templateId?: number;
}

/** 这一轮的产出该报哪个数。
 *
 * **「先筛一遍再写」模式下候选恒等于 0**——那个模式本来就不写库，段都攒在
 * found 里等人筛。照搬 candidates 等于给人一个永远是 0 的数字，看着就像
 * "跑了很多遍全是 0、模型坏了"，而真正的产出在旁边那个「筛一筛 N 段」上。
 */
const seekYield = (sp: { review?: boolean; found?: number; candidates: number }): string =>
  sp.review ? `找到 ${sp.found ?? 0} 段待筛（这个模式不直接写候选）` : `得 ${sp.candidates} 条候选`;

/** 模型这一批是怎么答的，写成一句人话。
 *  只报「得 0 条候选」的话，四种完全不同的原因长得一模一样（见 ans_* 的注释）。 */
const answerNote = (sp: { clips_sent: number; ans_label?: number; ans_unclear?: number;
                          ans_lowconf?: number; ans_error?: number }): string => {
  const sent = sp.clips_sent || 0;
  if (!sent) return "";
  const label = sp.ans_label ?? 0, unclear = sp.ans_unclear ?? 0;
  const low = sp.ans_lowconf ?? 0, err = sp.ans_error ?? 0;
  if (!label && !unclear && !low && !err) return "";      // 老数据没有这几个数
  const none = Math.max(0, sent - label - unclear - err);
  const bits: string[] = [];
  if (none) bits.push(`判 none ${none}`);
  if (unclear) bits.push(`看不清 ${unclear}`);
  if (low) bits.push(`判出来但没过置信度线 ${low}`);
  if (err) bits.push(`失败 ${err}`);
  return bits.length ? `（${bits.join("、")}）` : "";
};

export default function Projects() {
  const isDark = useThemeStore((s) => s.mode === "dark");
  const navigate = useNavigate();
  // 标注员：每个项目里退回给我、还没改好的片段条数（项目名旁边的红色数字）
  const returnedSegs = useReturnedSegments();
  const qc = useQueryClient();
  const userId = useAuthStore((s) => s.userInfo?.id);
  // 我看过哪些任务（记在本机）：看过的整行淡黄底、任务 ID 旁加个小圆点，
  // 几百个任务翻下来不用靠记忆判断哪个点开过
  const [viewed, setViewed] = useState<Record<string, number>>({});
  // 上一个看的单独一种高亮（蓝色）：整页都看黄了之后，还能一眼找回刚才停在哪
  const [lastViewed, setLastViewed] = useState<number | null>(null);
  useEffect(() => {
    setViewed(loadViewed(userId ?? null));
    setLastViewed(loadLastViewed(userId ?? null));
  }, [userId]);
  const role = useAuthStore((s) => s.userInfo?.role);
  const isAdmin = role === "admin" || role === "super_admin";

  const { data, isLoading } = useQuery({ queryKey: ["projects"], queryFn: listProjects });
  // 两步拉：轻量的（只有任务状态、样本名，快）先到，项目行「共几个 / 待认领几个」马上出来；
  // 带片段统计的完整列表（要几秒）后到，到了替换掉。完整的一旦有了就一直用它（改动后只刷那几行）
  // 每个项目「抓挠」还有多少没通过 / 没审：不用展开就能看到（服务端按项目汇总）
  // 「抓挠」不再写死：按我自己选的「现在重点补什么」统计（顶部那个开关，每人一个，默认抓挠，可切到负例）
  const { data: focus } = useQuery({ queryKey: ["label-focus"], queryFn: getLabelFocus, staleTime: 30_000 });
  const focusLabels = focus?.labels ?? ["抓挠"];
  // 负例显示成「负例·舔」：一眼知道现在补的是负例、是哪一类
  const focusName = focus?.title ?? focus?.name ?? "抓挠";
  // 下拉里每一类标出数据池现在有多少：负例哪一类太少一眼看出来，先补最缺的。
  // 池子统计要扫全库，等下拉打开再拉（平时不占请求），拿到后 5 分钟内复用
  const [focusOpen, setFocusOpen] = useState(false);
  const { data: poolSum } = useQuery({
    queryKey: ["data-pool", "summary", "focus-stats"],
    queryFn: () => poolSummary({}),
    enabled: focusOpen,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  /** 这一类在数据池里有多少段、多长。labels 是同一类的新旧名字（舔 / 舔身体），按根类别合起来算 */
  const poolStat = (labels: string[]) => {
    const names = new Set(labels);
    const rows = (poolSum?.by_root ?? []).filter((b) => names.has(b.name));
    return { n: rows.reduce((a, b) => a + b.n, 0), hours: rows.reduce((a, b) => a + b.hours, 0) };
  };
  /** 时长的紧凑写法：1天2时 / 3时38分 / 45秒。别让人拿分钟数去心算 */
  const fmtDur = (sec: number) => {
    let t = Math.max(0, Math.round(sec));
    const out: string[] = [];
    for (const [unit, name] of [[86400, "天"], [3600, "时"], [60, "分"], [1, "秒"]] as const) {
      const v = Math.floor(t / unit);
      t -= v * unit;
      if (v) out.push(`${v}${name}`);
      if (out.length === 2) break;
    }
    return out.join("") || "0";
  };
  // 下拉里的条子按同一组里最长的那一类归一（抓挠快 12 小时，跟负例放一起比，负例全成一条线了）
  const groupMax = (neg: boolean) => Math.max(1, ...(focus?.options ?? [])
    .filter((o) => !!o.neg === neg)
    .map((o) => poolStat(o.labels ?? [o.name]).hours * 3600));
  const isFocusLabel = (l: { display_name: string; code?: string | null }) =>
    focusLabels.includes(l.display_name) || (!!l.code && focusLabels.includes(l.code));
  const { data: scratchReview } = useQuery({
    queryKey: ["label-review", focusLabels.join(",")], queryFn: () => getLabelReview(focusLabels.join(",")),
    refetchInterval: 60_000, staleTime: 20_000,
  });
  const { data: liteTasks } = useQuery({ queryKey: ["tasks-lite"], queryFn: listTasksLite, staleTime: 30_000 });
  // 专项判一条 / 撤回一条：任务行、项目行、顶部按钮上的「专项 待判 N」马上跟着变（乐观更新），
  // 然后后台再拉一次统计对账。不这样的话要等统计每分钟一次的自动刷新
  useEffect(() => {
    type LR = Awaited<ReturnType<typeof getLabelReview>>;
    const onChange = (e: Event) => {
      const { taskId, label, delta } = (e as CustomEvent<{ taskId: number; label: string; delta: number }>).detail;
      const patchTask = (old: Task[] | undefined) =>
        old?.map((t) => (t.id === taskId ? { ...t, cand_spot_pending: Math.max(0, (t.cand_spot_pending ?? 0) + delta) } : t));
      const pid = [...(qc.getQueryData<Task[]>(["tasks-lite"]) ?? []),
                   ...qc.getQueriesData<Task[]>({ queryKey: ["tasks", "project"] }).flatMap(([, d]) => d ?? [])]
        .find((t) => t.id === taskId)?.project_id;
      qc.setQueriesData<Task[]>({ queryKey: ["tasks", "project"] }, patchTask);
      qc.setQueryData<Task[]>(["tasks-lite"], patchTask);
      if (pid != null) {
        const k = String(pid);
        qc.setQueriesData<LR>({ queryKey: ["label-review"] }, (old) => {
          if (!old) return old;
          const spot = { ...(old.spot ?? {}) };
          spot[k] = Math.max(0, (spot[k] ?? 0) + delta);
          if (!spot[k]) delete spot[k];
          const sl = { ...(old.spot_labels ?? {}) };
          const m = { ...(sl[k] ?? {}) };
          m[label] = Math.max(0, (m[label] ?? 0) + delta);
          if (!m[label]) delete m[label];
          sl[k] = m;
          return { ...old, spot, spot_labels: sl, spot_total: Math.max(0, (old.spot_total ?? 0) + delta) };
        });
      }
      // 后台对账：服务器那边的统计为准（几百毫秒后到，界面已经先变了）
      window.setTimeout(() => qc.invalidateQueries({ queryKey: ["label-review"] }), 800);
    };
    window.addEventListener("special-cand-changed", onChange);
    return () => window.removeEventListener("special-cand-changed", onChange);
  }, [qc]);
  // 标签模板是队友在维护的：切回这个页面就重新拉一次，别让人对着旧标签标
  const { data: allLabels } = useQuery({
    queryKey: ["labels"],
    queryFn: () => listLabels(),
    refetchOnWindowFocus: true,
  });
  const { data: samples } = useQuery({ queryKey: ["samples"], queryFn: listSamples, enabled: isAdmin });
  const { data: users } = useQuery({ queryKey: ["users"], queryFn: listUsers, enabled: isAdmin });
  const { data: templates } = useQuery({
    queryKey: ["label-templates"],
    queryFn: listLabelTemplates,
    enabled: isAdmin,
  });

  const [open, setOpen] = useState(false);
  // 翻页记在这台电脑上：项目列表第几页、每页几条；每个项目的任务列表各自第几页。刷新回来还在原来那页
  const [pager, setPagerState] = useState<{ current: number; pageSize: number; tasks: Record<number, { current: number; pageSize: number }> }>(() => {
    try {
      const v = JSON.parse(localStorage.getItem("projects-pager") || "null");
      if (v && typeof v.current === "number") return { tasks: {}, ...v };
    } catch { /* 读不到就从第一页开始 */ }
    return { current: 1, pageSize: 10, tasks: {} };
  });
  const setPager = (patch: Partial<typeof pager>) =>
    setPagerState((prev) => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem("projects-pager", JSON.stringify(next)); } catch { /* 存不了就算了 */ }
      return next;
    });
  // 一键去重：勾了几个项目就去重那几个，没勾就全部项目；一个一个跑，按钮上显示做到第几个
  const [dedupeSel, setDedupeSel] = useState<number[]>([]);
  // 只看做过隐私遮罩的项目（开着的 + 做过但关着的）。记在这台电脑上
  const [specialOnly, setSpecialOnly] = useState(() => {
    try { return localStorage.getItem("projects-special-only") === "1"; } catch { return false; }
  });
  const SPECIAL_FILTER = { spot: true, cand: false, candLabels: [] as string[], labels: [] as number[],
                           unreviewedOnly: false, segReturned: false, status: "ALL" as const };
  // 专项模式下按背景挑：全部 / 普通 / 任务已通过 / 跟已有片段重叠 / 两样都是（记在这台浏览器里）
  const [specialKind, setSpecialKind] = useState<"all" | SpotKind>(() => {
    try { return (localStorage.getItem("projects-special-kind") as "all" | SpotKind) || "all"; } catch { return "all"; }
  });
  const pickSpecialKind = (v: "all" | SpotKind) => {
    setSpecialKind(v);
    try { localStorage.setItem("projects-special-kind", v); } catch { /* 隐私模式 */ }
  };
  const specialOf = (pid: number) => scratchReview?.spot?.[String(pid)] ?? 0;
  const specialWhat = (pid: number) => Object.keys(scratchReview?.spot_labels?.[String(pid)] ?? {}).join("/") || "抓挠";
  const toggleSpecialOnly = () => setSpecialOnly((v) => {
    try { localStorage.setItem("projects-special-only", v ? "0" : "1"); } catch { /* 隐私模式 */ }
    if (!v) {
      if (fillOnly) { try { localStorage.setItem("projects-fill-only", "0"); } catch { /* 隐私模式 */ } setFillOnly(false); }
      // 打开：有专项的项目都切到「只看专项任务」，只有一个就直接展开
      const pids = Object.entries(scratchReview?.spot ?? {}).filter(([, n]) => n > 0).map(([k]) => Number(k));
      pids.forEach((pid) => setFilter(pid, SPECIAL_FILTER));
      if (pids.length === 1) setExpandedKeys(() => pids);
    }
    return !v;
  });
  // 补标模式：模型在没人标的时间里报的抓挠（unl_fill），跟专项一样做成顶部开关；记在这台浏览器里
  const [fillOnly, setFillOnly] = useState(() => {
    try { return localStorage.getItem("projects-fill-only") === "1"; } catch { return false; }
  });
  const FILL_FILTER = { fill: true, spot: false, cand: false, candLabels: [] as string[], labels: [] as number[],
                        unreviewedOnly: false, segReturned: false, status: "ALL" as const };
  const fillOf = (pid: number) => scratchReview?.fill?.[String(pid)] ?? 0;
  const toggleFillOnly = () => {
    const on = !fillOnly;
    try { localStorage.setItem("projects-fill-only", on ? "1" : "0"); } catch { /* 隐私模式 */ }
    const pids = Object.entries(scratchReview?.fill ?? {}).filter(([, n]) => n > 0).map(([k]) => Number(k));
    if (on) {
      // 跟专项模式互斥，免得两个过滤叠在一起什么都看不到
      if (specialOnly) { try { localStorage.setItem("projects-special-only", "0"); } catch { /* 隐私模式 */ } setSpecialOnly(false); }
      pids.forEach((pid) => setFilter(pid, FILL_FILTER));
      if (pids.length === 1) setExpandedKeys(() => pids);
    } else {
      pids.forEach((pid) => setFilter(pid, { fill: false }));
    }
    setFillOnly(on);
  };
  // 项目分组：名字就是日期的是日常标注；「模型测试…」是测试集用的；其余是老数据 / 临时项目。
  // 测试项目的「未通过 / 未审」对日常标注没意义，分开看不干扰。记在这台浏览器
  type ProjGroup = "date" | "test" | "other" | "all";
  const projGroupOf = (name: string): Exclude<ProjGroup, "all"> =>
    /^\d{4}-\d{2}-\d{2}$/.test(name) ? "date" : name.startsWith("模型测试") ? "test" : "other";
  const [projGroup, setProjGroupState] = useState<ProjGroup>(() => {
    try { return (localStorage.getItem("projects-group") as ProjGroup) || "date"; } catch { return "date"; }
  });
  const setProjGroup = (g: ProjGroup) => {
    setProjGroupState(g);
    try { localStorage.setItem("projects-group", g); } catch { /* 隐私模式 */ }
  };
  const [maskOnly, setMaskOnly] = useState(() => {
    try { return localStorage.getItem("projects-mask-only") === "1"; } catch { return false; }
  });
  const toggleMaskOnly = () => setMaskOnly((v) => {
    try { localStorage.setItem("projects-mask-only", v ? "0" : "1"); } catch { /* 隐私模式 */ }
    return !v;
  });
  const [cleanScan, setCleanScan] = useState<SmartCleanScan | null>(null);
  const [cleanScanning, setCleanScanning] = useState(false);
  const [cleanProg, setCleanProg] = useState<SmartCleanProgress | null>(null);
  const [cleanBannerClosed, setCleanBannerClosed] = useState(false);
  const [staleCheck, setStaleCheck] = useState<StaleProjectsResp | null>(null);
  const [staleLoading, setStaleLoading] = useState(false);
  const [staleBannerClosed, setStaleBannerClosed] = useState(false);
  const [syncingProjId, setSyncingProjId] = useState<number | null>(null);
  const refreshStaleCheck = (showToast = true) => {
    setStaleLoading(true);
    getProjectsStaleCheck()
      .then((r) => {
        setStaleCheck(r);
        setStaleBannerClosed(false);
        if (showToast) {
          message.success(
            r.stale_count > 0
              ? `检测完成：发现 ${r.stale_count} 个日期项目有补传/漏入/未跑 AI 数据，已在下方列出`
              : `检测完成：全部 ${r.checked} 个日期项目均无遗漏`,
          );
        }
      })
      .catch(() => { if (showToast) message.error("检测补传/遗漏失败"); })
      .finally(() => setStaleLoading(false));
  };
  const handleSyncAndPrelabel = async (pid: number, pname: string, overwriteAi: boolean) => {
    setSyncingProjId(pid);
    try {
      const res = await syncAndPrelabelProject(pid, overwriteAi);
      const addMsg = res.added_tasks > 0 ? `已补入 ${res.added_tasks} 个新样本，` : "";
      const mSeq = res.models && res.models.length > 0 ? `（按流水线：${res.models.join(" → ")}）` : "";
      message.success(`项目 ${pname}：${addMsg}${overwriteAi ? "已启动全量重跑 AI 预标" : "已启动补跑新增 AI 预标"}${mSeq}`, 5);
      await pollPrelabel([pid]);
      refresh();
      refreshStaleCheck(false);
    } finally {
      setSyncingProjId(null);
    }
  };
  const prevCleanStatusRef = useRef<string>("idle");

  // 每日自动建项并跑 AI：后端严格等 NAS 传完、字节校验通过、目录静默后才建
  const [autoDaily, setAutoDaily] = useState<AutoDailyDashboard | null>(null);
  const [autoDailyOpen, setAutoDailyOpen] = useState(false);
  const [autoDailyLoading, setAutoDailyLoading] = useState(false);
  const [autoDailyRunning, setAutoDailyRunning] = useState<string>("");
  const [autoPickDates, setAutoPickDates] = useState<string[]>([]);
  const loadAutoDaily = async () => {
    setAutoDailyLoading(true);
    try {
      setAutoDaily(await getAutoDailyProject());
    } catch { /* 下次再试 */ } finally {
      setAutoDailyLoading(false);
    }
  };
  useEffect(() => {
    if (!isAdmin) return;
    void loadAutoDaily();
    const t = setInterval(() => { void loadAutoDaily(); }, autoDailyOpen ? 15_000 : 120_000);
    return () => clearInterval(t);
  }, [isAdmin, autoDailyOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  const patchAutoDaily = async (patch: Parameters<typeof updateAutoDailyProject>[0]) => {
    try {
      setAutoDaily(await updateAutoDailyProject(patch));
    } catch (e) {
      message.error(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const doRunAutoDaily = async (dates: string[], force = false) => {
    setAutoDailyRunning(dates.join(",") || "auto");
    try {
      const r = await runAutoDailyProject(dates.length ? dates : undefined, force);
      setAutoDaily(r.dashboard);
      const made = r.results.filter((x) => x.action === "created" || x.action === "supplemented");
      const wait = r.results.filter((x) => x.action === "waiting_nas");
      if (made.length) message.success(made.map((x) => x.reason).join("；"), 8);
      if (wait.length) message.warning(`暂不建项（等 NAS 传完）：${wait.map((x) => x.reason).join("；")}`, 8);
      if (!made.length && !wait.length) message.info(r.message || r.results.map((x) => x.reason).join("；") || "没有需要建的项目", 6);
      const pids = made.map((x) => x.project_id).filter((x): x is number => typeof x === "number");
      if (pids.length) setTimeout(() => pollPrelabel(pids), 800);
      setAutoPickDates([]);
      refresh();
    } catch (e) {
      message.error(`自动建项失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setAutoDailyRunning("");
    }
  };

  // 管理员打开页面时拉取每日自动检测结果与后台智能处理进度
  useEffect(() => {
    if (!isAdmin) return;
    segSmartCleanScanGet().then(setCleanScan).catch(() => {});
    getProjectsStaleCheck().then(setStaleCheck).catch(() => {});
    segSmartCleanProgress().then((p) => {
      prevCleanStatusRef.current = p.status;
      if (p.status !== "idle") setCleanProg(p);
    }).catch(() => {});
  }, [isAdmin]);

  // 后台智能处理运行期间每 1.5s 轮询任务级进度，结束后自动刷新项目列表与检测提示
  useEffect(() => {
    if (!isAdmin || cleanProg?.status !== "running") return;
    const t = setInterval(() => {
      segSmartCleanProgress().then((p) => {
        setCleanProg(p);
        if (prevCleanStatusRef.current === "running" && p.status !== "running") {
          refresh();
          segSmartCleanScanGet().then(setCleanScan).catch(() => {});
        }
        prevCleanStatusRef.current = p.status;
      }).catch(() => {});
    }, 1500);
    return () => clearInterval(t);
  }, [isAdmin, cleanProg?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const triggerSmartClean = async (projectIds?: number[] | null) => {
    const r = await segSmartCleanStart(projectIds, 1500);
    prevCleanStatusRef.current = r.progress.status;
    setCleanProg(r.progress);
    setDedupeSel([]);
    if (!r.started) {
      message.info("已有批量智能处理正在后台运行");
    }
  };

  const triggerScanNow = async () => {
    setCleanScanning(true);
    try {
      const rep = await segSmartCleanScanNow();
      setCleanScan(rep);
      setCleanBannerClosed(false);
      message.success(
        rep.tasks_need_clean > 0
          ? `检测完成：发现 ${rep.projects_need_clean} 个项目 / ${rep.tasks_need_clean} 个任务待清理`
          : "检测完成：所有启用项目均已干净，无需清理",
      );
    } finally {
      setCleanScanning(false);
    }
  };
  const [editing, setEditing] = useState<Project | null>(null);
  const [form] = Form.useForm<FormValues>();

  const [assignTarget, setAssignTarget] = useState<Project | null>(null);
  const [assignUserId, setAssignUserId] = useState<number | null>(null);
  const [includeClaimed, setIncludeClaimed] = useState(false);
  const [assigning, setAssigning] = useState(false);

  const [workspaceTask, setWorkspaceTask] = useState<Task | null>(null);
  const [workspaceSegId, setWorkspaceSegId] = useState<number | null>(null);
  const [relabelModalPid, setRelabelModalPid] = useState<number | null>(null);
  const [relabelItems, setRelabelItems] = useState<RelabeledSegmentItem[]>([]);
  const [relabelLoading, setRelabelLoading] = useState(false);
  const [relabelOrigFilter, setRelabelOrigFilter] = useState<string | null>(null);
  const [revertingItemId, setRevertingItemId] = useState<number | null>(null);
  const openRelabelModal = async (pid: number, defaultOrig?: string | null) => {
    setRelabelModalPid(pid);
    setRelabelOrigFilter(defaultOrig ?? null);
    setRelabelLoading(true);
    try {
      const r = await listRelabeledSegments(pid);
      setRelabelItems(r.items ?? []);
    } catch {
      setRelabelItems([]);
    } finally {
      setRelabelLoading(false);
    }
  };
  // 每个项目展开后的任务筛选（按状态 / 按样本名搜索），一个项目上百个任务时靠翻页找
  // "标注中"的那几个太费劲。展开状态自己管，这样点汇总里的状态 Tag 能直接展开并筛选。
  type StatusFilter = TaskStatus | "ALL" | "IN_PROGRESS_STARTED" | "IN_PROGRESS_EMPTY";
  // labels：只看含这些类别片段的任务；aiPending：只看还有 AI 待确认片段的任务——
  // 批量预标注完想专门审某一类（比如抓挠），靠这两个直接挑出要看的任务
  // noCsv：只看 IMU CSV 是空的任务（打开就报"CSV 没有数据行"），管理员筛出来一键删掉，别分给别人
  // cand：只看还有「疑似片段」待判断的任务。它跟 labels 是两回事——候选不在片段里，
  // 一个"抓挠 0 段"的任务照样可能压着十几条候选，光看类别筛选会整个漏掉
  // candLabels：「疑似片段」里的二级筛选——只看某几类候选。选项只列**这批候选里
  // 实有的类别**，项目全量标签里大半是一条候选都没有的，摆出来只是让人一个个试
  // minConf：疑似片段置信度 ≥ 多少 %（选了候选类别就只看那几类）；hours：样本采集的整点时段（13 = 13:00~13:59），可多选
  type TaskFilter = { status: StatusFilter; q: string; labels: number[]; aiPending: boolean; cand: boolean; candLabels: string[]; spot?: boolean; fill?: boolean; imu: string; noCsv: boolean; unassigned: boolean; segReturned: boolean; showAllLabels: boolean;
    minConf?: number | null; hours?: number[];
    /** 只看有重叠的 / 只看有「待定」片段的（审核时最常看的两类） */
    overlapOnly?: boolean; uncertainOnly?: boolean;
    /** 只看有 🔖 备忘的任务（打了复合 / 边界 / 画面≠IMU…，留着以后处理的） */
    marked?: boolean;
    /** 只看某个人审核通过的（几个人一起审时挑出来复查） */
    reviewer?: number | null;
    /** 审核时间段（YYYY-MM-DD，含两头）：只看这段时间里审核通过过片段的任务 */
    reviewedFrom?: string | null;
    reviewedTo?: string | null;
    /** 只看还有片段没审的（选了类别就只算那几类，含子类）：比如只看抓挠还没审的 */
    unreviewedOnly?: boolean;
    /** 选了类别时：只看这几类里最长一段 ≥ 这么多秒的任务（挑长片段进数据池） */
    minSec?: number | null;
    /** 按 AI 来源模型筛查（如 #60·严 / RF·严） */
    aiModel?: string | null;
    /** 按视频黑屏检测筛选 */
    videoHealth?: "bad" | "all_blank" | "blank" | "partial" | "ok" | null };
  // 筛选和展开的项目记在 localStorage：刷新页面回来还是刚才那个视图（比如只看抓挠），不用重新点
  const [taskFilters, setTaskFilters] = useState<Record<number, TaskFilter>>(() => {
    try {
      const v = JSON.parse(localStorage.getItem("projects-task-filters") || "{}");
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("projects-task-filters", JSON.stringify(taskFilters));
    } catch {
      /* 存不了就算了 */
    }
  }, [taskFilters]);
  const [expandedKeys, setExpandedKeys] = useState<number[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem("projects-expanded") || "[]");
      return Array.isArray(v) ? v.filter((x) => typeof x === "number").slice(-1) : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("projects-expanded", JSON.stringify(expandedKeys));
    } catch {
      /* 存不了就算了 */
    }
  }, [expandedKeys]);
  // 带片段统计的完整列表**只拉展开了的项目**。以前一次拉全部（1.1 万个任务，十几秒），
  // 经常超过 15 秒的请求超时，整页报「timeout of 15000ms exceeded」，全部标签也要等它
  const fullQs = useQueries({
    queries: expandedKeys.map((pid) => ({
      queryKey: ["tasks", "project", pid],
      queryFn: () => listTasks(pid),
      staleTime: 30_000,
    })),
  });
  const videoHealthQs = useQueries({
    queries: expandedKeys.map((pid) => ({
      queryKey: ["video-health", pid],
      queryFn: () => getProjectVideoHealth(pid),
      staleTime: 60_000,
    })),
  });
  const videoHealthOf = (pid: number): ProjectHealth | undefined => {
    const idx = expandedKeys.indexOf(pid);
    return idx >= 0 ? videoHealthQs[idx]?.data : undefined;
  };
  const fullByProject = new Map<number, Task[]>();
  expandedKeys.forEach((pid, i) => { const d = fullQs[i]?.data; if (d) fullByProject.set(pid, d); });
  const fullKey = expandedKeys.map((pid, i) => `${pid}:${fullQs[i]?.dataUpdatedAt ?? 0}`).join(",");
  // 展开的项目用完整的那份，其余用轻量的（只有状态、样本名——项目行的「共几个 / 待认领几个」够用）
  const allTasks = useMemo(() => {
    if (!liteTasks && !fullByProject.size) return undefined;
    const full = [...fullByProject.values()].flat();
    return [...(liteTasks ?? []).filter((t) => !fullByProject.has(t.project_id)), ...full];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liteTasks, fullKey]);
  const statsLoadingOf = (pid: number) => !fullByProject.has(pid);

  const filterOf = (projectId: number): TaskFilter => ({
    status: "ALL" as const, q: "", labels: [], aiPending: false, cand: false, candLabels: [], minConf: null, hours: [], imu: "ALL", noCsv: false, unassigned: false, segReturned: false, showAllLabels: false,
    ...(taskFilters[projectId] as Partial<TaskFilter> | undefined),
  });
  // 按审核时间段筛：每段的审核时间要精确算，单独问一次后端（展开着、设了时间段的项目才问）
  const rangeQs = useQueries({
    queries: expandedKeys.map((pid) => {
      const f = filterOf(pid);
      const on = !!(f.reviewedFrom || f.reviewedTo);
      return {
        queryKey: ["approvals-in-range", pid, f.reviewedFrom ?? null, f.reviewedTo ?? null, f.reviewer ?? null],
        queryFn: () => getApprovalsInRange(pid, f.reviewedFrom, f.reviewedTo, f.reviewer),
        enabled: on,
        staleTime: 30_000,
      };
    }),
  });
  const rangeOf = (pid: number) => {
    const f = filterOf(pid);
    if (!(f.reviewedFrom || f.reviewedTo)) return null;
    return rangeQs[expandedKeys.indexOf(pid)]?.data ?? {};
  };
  const projLabelNames = (projectId: number, ids: number[]) =>
    ids.map((id) => labelsOf(projectId).find((l) => l.id === id)?.display_name).filter((x): x is string => !!x);
  const minMsOf = (projectId: number) => {
    const f = filterOf(projectId);
    return f.labels.length && f.minSec ? f.minSec * 1000 : 0;
  };
  const fmtSecShort = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)}分${Math.round(sec % 60)}秒` : `${sec.toFixed(1)}s`);
  // 样本采集开始的整点（multicam_20261114_150000246_imu20 → 15）；认不出就是 null
  const hourOfTask = (t: Task): number | null => {
    const m = /_\d{8}_(\d{2})\d{4}/.exec(String(sampleCode(t.sample_id) ?? ""));
    return m ? Number(m[1]) : null;
  };
  const setFilter = (projectId: number, patch: Partial<TaskFilter>) =>
    setTaskFilters((prev) => ({ ...prev, [projectId]: { ...filterOf(projectId), ...patch } }));
  const [workspaceReadOnly, setWorkspaceReadOnly] = useState(false);
  // 打开工作台时带过去的类别筛选，见 openWorkspace
  const [workspaceFocusLabels, setWorkspaceFocusLabels] = useState<number[]>([]);
  const [workspaceFocusCands, setWorkspaceFocusCands] = useState<string[]>([]);
  const [workspaceJump, setWorkspaceJump] = useState(false);
  // 项目片段汇总里展开了哪些大类（看细类）
  const [sumOpen, setSumOpen] = useState<Set<number>>(new Set());
  const [sumFlat, setSumFlatState] = useState(loadSummaryFlat);
  const setSumFlat = (v: boolean) => { setSumFlatState(v); saveSummaryFlat(v); };
  const [workspaceLabels, setWorkspaceLabels] = useState<LabelDefinition[]>([]);
  // 工作台开着时标签变了（队友加了类别 / 调了层级）：跟着换，别停在打开那一刻的旧标签上
  useEffect(() => {
    if (!workspaceTask || !allLabels?.length) return;
    const fresh = allLabels.filter((l) => l.project_id === workspaceTask.project_id);
    if (fresh.length) setWorkspaceLabels(fresh);
  }, [allLabels, workspaceTask]);

  const [createForProject, setCreateForProject] = useState<Project | null>(null);
  const [createForm] = Form.useForm();
  const [bulkForProject, setBulkForProject] = useState<Project | null>(null);
  const [bulkSelected, setBulkSelected] = useState<Set<number>>(new Set());
  const [bulkTaskType, setBulkTaskType] = useState<"from_scratch" | "ai_assisted">("from_scratch");
  const [bulkAssignee, setBulkAssignee] = useState<number | null>(null);
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  // 项目级批量 AI 预标注：每个项目各自一份进度，正在跑的每 2 秒轮询一次
  const [prelabelTarget, setPrelabelTarget] = useState<Project | null>(null);
  const [prelabelOverwrite, setPrelabelOverwrite] = useState(() => getSavedBool(PRELABEL_OVERWRITE_KEY, false));
  // 有人工标注的任务只补疑似片段。默认开：不开的话这些任务整个跳过，算法加了新候选类别也补不上；
  // 开了也不会动任何片段（见后端 keep_human）
  const [prelabelKeepHuman, setPrelabelKeepHuman] = useState(() => getSavedBool(PRELABEL_KEEP_HUMAN_KEY, true));
  // 只补负例片段：配负例挖掘模型用，模型判成负例的那几段直接写成 AI 片段。默认关
  const [prelabelNegOnly, setPrelabelNegOnly] = useState(() => getSavedBool(PRELABEL_NEG_ONLY_KEY, false));
  const [prelabelSupplementOnly, setPrelabelSupplementOnly] = useState(false);
  // 记住上次用的版本：用惯哪个就默认哪个，不用每次重选
  const [prelabelMode, setPrelabelMode] = useState<InferMode>(
    () => (getSavedText(PRELABEL_MODE_KEY, DEFAULT_INFER_MODE) as InferMode)
  );
  // 新建项目 / 批量导入时 ai_assisted 自动跑预标注用哪个版本
  // 版本下拉的选项（线上 + 端侧）。端侧有哪几个是问服务拿的，不写死
  const { options: inferOptions, edgeOffline } = useInferModes();
  const [createInferMode, setCreateInferMode] = useState<InferMode>(
    () => (getSavedText(CREATE_MODE_KEY + "-v3", DEFAULT_PRIMARY_MODE) as InferMode)
  );
  // 辅补漏模型：主模型跑完按顺序再跑，只补主模型漏掉的前景行为。
  // 跟主模型一样记住上次的组合，建项目基本都套同一套主+辅
  const [createAuxModes, setCreateAuxModes] = useState<string[]>(() => {
    try {
      const v = JSON.parse(getSavedText(CREATE_AUX_KEY, JSON.stringify(DEFAULT_AUX_MODES)));
      return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [...DEFAULT_AUX_MODES];
    } catch {
      return [...DEFAULT_AUX_MODES];
    }
  });
  const inferValueSet = useMemo(() => {
    const s = new Set<string>();
    for (const g of inferOptions as unknown as { value?: string; options?: { value?: string }[] }[]) {
      if (g.options) g.options.forEach((o) => o.value && s.add(o.value));
      else if (g.value) s.add(g.value);
    }
    return s;
  }, [inferOptions]);
  // 真正提交的辅模型：去掉跟主模型重复的、以及已经下架（下拉里没有了）的
  const effectiveAuxModes = createAuxModes.filter(
    (m) => m !== createInferMode && (inferValueSet.size === 0 || inferValueSet.has(m))
  );
  const [prelabelStarting, setPrelabelStarting] = useState(false);
  const [prelabelProgress, setPrelabelProgress] = useState<Record<number, PrelabelProgress>>({});
  // 大模型看视频找动作：视觉大模型（API）看视频挑出像舔/啃/抓/蹭的几秒，写成候选给人确认
  const [seekTarget, setSeekTarget] = useState<Project | null>(null);
  const [seekProgress, setSeekProgress] = useState<Record<number, VisionSeekProgress>>({});
  const [seekLabels, setSeekLabels] = useState<string[]>([]);
  // 部位问到多细。层级标签上线后「啃」底下有 37 条子孙，全送过去 prompt 又长、模型在几十个
  // 选项里也挑不准（几帧俯拍根本分不出左右）。默认到「具体部位」这一层
  const [seekPartDepth, setSeekPartDepth] = useState(2);
  // 默认跑「全部机位」：一只狗常常两三路都有，只跑一个槽位等于凭空扔掉别的角度，
  // 而槽位编号本身又不是机位号（见 camSlots），让人去猜该选哪个是不合理的
  const [seekCam, setSeekCam] = useState<"cam1" | "cam2" | "cam3" | "all">("all");
  const [seekMaxClips, setSeekMaxClips] = useState(120);
  const [seekLimit, setSeekLimit] = useState<number | null>(null);
  // 默认**直接跑**，不是先试算。试算只回答"这一批要花多少钱"，它没有结果可看，
  // 而默认勾着它的后果是：人点了「开始」，等半天，回来发现什么都没有。
  // 想知道花费的时候再勾——跑完有「先筛一遍再写」兜着，写不写还是人说了算
  // 界面上不再有这个勾（本地模型不花钱，试算没意义，跑完还没结果）。
  // 常量 false：请求体那一项保持原样，接口不用改
  const seekDryRun = false;
  // 先筛一遍再写：跑完不直接写候选，把找到的段摆成一屏让人勾。默认开——
  // 模型一次能出几千段，错的直接进候选列表的话，人得跨几十个任务一条条排除
  const [seekReview, setSeekReview] = useState(true);
  // 筛选那一屏
  const [reviewOpen, setReviewOpen] = useState<number | null>(null);
  const [phraseTarget, setPhraseTarget] = useState<Project | null>(null);
  // 按来源清理画面候选：一轮搜坏了，不用为它删掉整个项目
  // cam1/cam2/cam3 这三个槽位各装了什么（按真实路径数出来的）。
  // 那不是机位号——狗场的「cam2」往往是天花板公共区，影棚的「cam2」只是另一个角度，
  // 光写 cam1/cam2/cam3 让人以为是同一回事，选错了找到的狗对不上这条 IMU
  const [camSlots, setCamSlots] = useState<Awaited<ReturnType<typeof getCamSlots>> | null>(null);
  // 只跑这几处「场地·机位」。空 = 不限。
  // **人脑子里的单位是「影棚」「狗场2 的 cam4」，不是"第几个槽位"**——槽位是导入时
  // 的装箱顺序，影棚和狗场恰好都被塞进第 1 个，于是"选 cam1"等于两处一起跑
  const [seekScopes, setSeekScopes] = useState<string[]>([]);
  const [purgeTarget, setPurgeTarget] = useState<Project | null>(null);
  const [purgeSrc, setPurgeSrc] = useState<Awaited<ReturnType<typeof getCandidateSources>> | null>(null);
  const [purgeBusy, setPurgeBusy] = useState(false);
  // 默认不碰人已经判过的：已确认/已排除/待定是人的判断，删了就白判了
  const [purgeDecided, setPurgeDecided] = useState(false);
  const loadPurge = async (id: number) => {
    setPurgeSrc(null);
    setPurgeSrc(await getCandidateSources(id));
  };
  const openPurge = (p: Project) => {
    setPurgeTarget(p);
    setPurgeDecided(false);
    loadPurge(p.id);
  };
  const [reviewFound, setReviewFound] = useState<SeekFound[]>([]);
  const [reviewLoading, setReviewLoading] = useState(false);
  const openReview = async (pid: number) => {
    setReviewOpen(pid);
    setReviewLoading(true);
    try {
      setReviewFound((await getVisionSeekFound(pid)).found);
    } finally {
      setReviewLoading(false);
    }
  };
  const [seekLlm, setSeekLlm] = useState<string>(() => getSavedText(SEEK_LLM_KEY, ""));
  const { data: llmProviders } = useQuery({ queryKey: ["llm-providers"], queryFn: listLlmProviders, enabled: isAdmin });
  const [seekStarting, setSeekStarting] = useState(false);
  const seekPrevRef = useRef<Record<number, string>>({});
  // 画面向量索引：建一次，之后工作台里「找相似」免费瞬间
  const [indexTarget, setIndexTarget] = useState<Project | null>(null);
  // 档位：fast 只解关键帧（这批素材约 12 秒一帧，全量几分钟），fine 每秒一帧（一路十几秒）。
  // 默认 fast：第一次建索引的人要的是"先能搜起来"，而不是等 40 分钟；
  // 精档留给"这几路我要认真扩样本"那一步，按需建
  const [indexMode, setIndexMode] = useState<"fine" | "fast">("fast");
  const [indexProgress, setIndexProgress] = useState<Record<number, VisionIndexProgress>>({});
  const [indexCam, setIndexCam] = useState<"all" | "cam1" | "cam2" | "cam3">("all");
  const [indexForce, setIndexForce] = useState(false);
  const [indexStarting, setIndexStarting] = useState(false);
  const indexPrevRef = useRef<Record<number, string>>({});
  const pollIndex = async (ids: number[]) => {
    const results = await Promise.all(ids.map((id) => getVisionIndexStatus(id).catch(() => null)));
    setIndexProgress((prev) => {
      const next = { ...prev };
      results.forEach((p, i) => {
        if (p) next[ids[i]] = p;
      });
      return next;
    });
    results.forEach((p, i) => {
      if (!p) return;
      const was = indexPrevRef.current[ids[i]];
      indexPrevRef.current[ids[i]] = p.status;
      if (was === "running" && p.status !== "running") {
        if (p.status === "done") message.success(`画面索引完成：新建 ${p.built} 路，已有 ${p.cached} 路，失败 ${p.failed} 路`, 6);
        else if (p.status === "error") message.error(`建索引出错：${p.error_message}`);
      }
    });
  };

  // 秒数 → "约 3 分钟" / "约 1 小时 20 分钟" / "不到 1 分钟"，进度条旁边和弹窗里都用
  const fmtEta = (sec: number | null | undefined) => {
    if (sec == null) return null;
    const m = Math.ceil(sec / 60);
    if (m < 1) return "不到 1 分钟";
    if (m < 60) return `约 ${m} 分钟`;
    return `约 ${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
  };
  // 秒数 → "0:07" / "3:42" / "1:02:15"，精确到秒，从 0 开始计，跑完看总耗时用
  const fmtClock = (sec: number | null | undefined) => {
    const s = Math.max(0, Math.round(sec ?? 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
  };
  const prevStatusRef = useRef<Record<number, string>>({});
  // 弹窗里展示的历史运行记录（每次跑完后端记一条）
  const [prelabelHistory, setPrelabelHistory] = useState<PrelabelRun[]>([]);
  useEffect(() => {
    if (!prelabelTarget) return;
    getProjectPrelabelHistory(prelabelTarget.id)
      .then(setPrelabelHistory)
      .catch(() => setPrelabelHistory([]));
  }, [prelabelTarget?.id]);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["projects"] });
    qc.invalidateQueries({ queryKey: ["tasks"] });
    qc.invalidateQueries({ queryKey: ["tasks-lite"] });
    qc.invalidateQueries({ queryKey: ["labels"] });
    qc.invalidateQueries({ queryKey: ["label-review"] });
  };

  const pollPrelabel = async (ids: number[]) => {
    const results = await Promise.all(ids.map((id) => getProjectPrelabelStatus(id).catch(() => null)));
    setPrelabelProgress((prev) => {
      const next = { ...prev };
      results.forEach((p, i) => {
        if (p) next[ids[i]] = p;
      });
      return next;
    });
    results.forEach((p, i) => {
      if (!p) return;
      const id = ids[i];
      const was = prevStatusRef.current[id];
      prevStatusRef.current[id] = p.status;
      // 从"跑着"变成"跑完"的那一刻提示一次并刷新任务列表（草稿段数变了）
      if (was === "running" && p.status !== "running") {
        if (p.status === "done") {
          message.success(`AI 预标注完成：成功 ${p.succeeded}，跳过 ${p.skipped}，失败 ${p.failed}`, 6);
        } else if (p.status === "error") {
          message.error(`AI 预标注出错：${p.error_message}`);
        }
        refresh();
      }
    });
  };

  const pollSeek = async (ids: number[]) => {
    const results = await Promise.all(ids.map((id) => getVisionSeekStatus(id).catch(() => null)));
    setSeekProgress((prev) => {
      const next = { ...prev };
      results.forEach((p, i) => {
        if (p) next[ids[i]] = p;
      });
      return next;
    });
    results.forEach((p, i) => {
      if (!p) return;
      const id = ids[i];
      const was = seekPrevRef.current[id];
      seekPrevRef.current[id] = p.status;
      if (was === "running" && p.status !== "running") {
        if (p.status === "done") {
          message.success(
            p.dry_run
              ? `预览完成：${p.succeeded} 个任务，本地筛出 ${p.clips_candidate} 段会送去问模型（没花钱）`
              : `大模型看视频找动作完成：${p.succeeded} 个任务，送 ${p.clips_sent} 段，${seekYield(p)}${answerNote(p)}，约 $${p.est_usd}`,
            8
          );
        } else if (p.status === "error") {
          message.error(`大模型看视频找动作出错：${p.error_message}`);
        }
        refresh();
      }
    });
  };

  // 页面打开只发 1 次批量请求（取代原来的 108×3=324 个并发请求，避免塞爆浏览器 6 连接池）
  const projectIds = (data ?? []).map((p) => p.id).join(",");
  useEffect(() => {
    if (!projectIds) return;
    const ids = projectIds.split(",").map(Number);
    getProjectsJobsStatus(ids)
      .then((res) => {
        if (res.prelabel) {
          setPrelabelProgress((prev) => {
            const next = { ...prev };
            for (const [k, v] of Object.entries(res.prelabel)) {
              next[Number(k)] = v;
              prevStatusRef.current[Number(k)] = v.status;
            }
            return next;
          });
        }
        if (res.seek) {
          setSeekProgress((prev) => {
            const next = { ...prev };
            for (const [k, v] of Object.entries(res.seek)) {
              next[Number(k)] = v;
              seekPrevRef.current[Number(k)] = v.status;
            }
            return next;
          });
        }
        if (res.index) {
          setIndexProgress((prev) => {
            const next = { ...prev };
            for (const [k, v] of Object.entries(res.index)) {
              next[Number(k)] = v;
              indexPrevRef.current[Number(k)] = v.status;
            }
            return next;
          });
        }
      })
      .catch(() => {});
  }, [projectIds]);
  // 打开工作台查看/标注时暂停后台项目进度轮询，把全部连接与带宽让给视频和波形
  const workspaceOpen = workspaceTask != null;
  const indexRunningIds = Object.values(indexProgress)
    .filter((p) => p.status === "running" || p.status === "paused")
    .map((p) => p.project_id)
    .join(",");
  useEffect(() => {
    if (!indexRunningIds || workspaceOpen) return;
    const timer = setInterval(() => pollIndex(indexRunningIds.split(",").map(Number)), 3000);
    return () => clearInterval(timer);
  }, [indexRunningIds, workspaceOpen]);
  const seekRunningIds = Object.values(seekProgress)
    .filter((p) => p.status === "running")
    .map((p) => p.project_id)
    .join(",");
  useEffect(() => {
    if (!seekRunningIds || workspaceOpen) return;
    const timer = setInterval(() => pollSeek(seekRunningIds.split(",").map(Number)), 3000);
    return () => clearInterval(timer);
  }, [seekRunningIds, workspaceOpen]);
  const runningIds = Object.values(prelabelProgress)
    .filter((p) => p.status === "running")
    .map((p) => p.project_id)
    .join(",");
  useEffect(() => {
    if (!runningIds || workspaceOpen) return;
    const timer = setInterval(() => pollPrelabel(runningIds.split(",").map(Number)), 3000);
    return () => clearInterval(timer);
  }, [runningIds, workspaceOpen]);

  // 项目里哪些任务会被批量预标注碰到：待认领/标注中，且还没存过任何片段
  // keepHuman 时有片段的任务也可能被处理（有人工痕迹的只补疑似片段），但列表里分不出哪些有人工痕迹，
  // 所以那种情况报的是上限
  // negOnly 时待认领 / 标注中的全部任务都会被处理（别的片段不碰，只写负例片段）
  const prelabelEligible = (projectId: number, overwrite: boolean, keepHuman = false, negOnly = false, supplementOnly = false) =>
    tasksOf(projectId).filter(
      (t) =>
        (t.status === "PENDING_ASSIGN" || t.status === "IN_PROGRESS") &&
        (supplementOnly || negOnly || overwrite || keepHuman || !(t.draft_item_count ?? 0))
    ).length;

  const handleStartPrelabel = async () => {
    if (!prelabelTarget) return;
    setPrelabelStarting(true);
    try {
      const r = await startProjectPrelabel(prelabelTarget.id, prelabelOverwrite, prelabelMode, prelabelKeepHuman,
                                           prelabelNegOnly, prelabelSupplementOnly);
      message.info(r.queued ? "这个项目已经有一批在跑，本次请求已排在后面" : "已开始，进度在项目行里看");
      await pollPrelabel([prelabelTarget.id]);
      setPrelabelTarget(null);
    } finally {
      setPrelabelStarting(false);
    }
  };

  // 大模型看视频找动作只认这四个父类（vision_service 有它们的一句话描述），部位子标签自动带上
  const SEEK_GROUPS = ["舔身体", "啃身体", "抓挠", "蹭身体"];
  const seekableLabels = (projectId: number) =>
    SEEK_GROUPS.filter((n) => (allLabels ?? []).some((l) => l.project_id === projectId && l.is_active && l.display_name === n));
  const seekEligible = (projectId: number) =>
    tasksOf(projectId).filter((t) => t.status === "PENDING_ASSIGN" || t.status === "IN_PROGRESS");
  const openSeek = (p: Project) => {
    setSeekLabels(seekableLabels(p.id));
    setSeekLimit(null);
    setSeekTarget(p);
    // 三个槽位各装了什么，要按这个项目的真实路径数出来才知道——写死 cam1/cam2/cam3
    // 只会让人以为那是机位号。数不出来就保持原样，别把整个对话框卡住
    setCamSlots(null);
    setSeekScopes([]);
    getCamSlots(p.id).then(setCamSlots).catch(() => setCamSlots(null));
    pollSeek([p.id]);
  };
  const handleStartSeek = async () => {
    if (!seekTarget) return;
    setSeekStarting(true);
    try {
      const eligible = seekEligible(seekTarget.id).map((t) => t.id);
      await startVisionSeek(seekTarget.id, {
        task_ids: seekLimit != null && seekLimit < eligible.length ? eligible.slice(0, seekLimit) : undefined,
        labels: seekLabels,
        part_depth: seekPartDepth,
        cam: seekCam,
        scopes: seekScopes,
        max_clips: seekMaxClips,
        dry_run: seekDryRun,
        review: seekReview,
        provider: seekLlm ? seekLlm.split("|")[0] : undefined,
        model: seekLlm ? seekLlm.split("|")[1] : undefined,
      });
      saveText(SEEK_LLM_KEY, seekLlm);
      message.info(seekDryRun
        ? "开始试算（只数会送多少段，不问模型、不花钱、没有结果），进度在项目行里看"
        : seekReview
          ? "已开始，进度在项目行里看。跑完先不写候选，回来点「筛一筛」过一眼再写"
          : "已开始，进度在项目行里看");
      await pollSeek([seekTarget.id]);
      setSeekTarget(null);
    } finally {
      setSeekStarting(false);
    }
  };

  // 新建项目一步到位：选样本 -> 建项目 -> 套标签模板 -> 批量建任务（可选 AI 预标注、
  // 指派）。项目名默认用选中样本的日期目录名，改过就不再自动覆盖。
  const [createSelected, setCreateSelected] = useState<Set<number>>(new Set());
  const [createTaskType, setCreateTaskType] = useState<"from_scratch" | "ai_assisted">("ai_assisted");
  const [createAssignee, setCreateAssignee] = useState<number | null>(null);
  const [nameAuto, setNameAuto] = useState(true);
  // 一次勾十几天的样本，然后每天各建一个项目。以前只能一天一天来：勾样本、
  // 起名、建、再重开弹窗——十几天就是十几遍同样的操作
  const [perDate, setPerDate] = useState(false);
  // 人手动点过「每天各建一个」就记住他的选择；没点过的话，勾了 ≥2 天默认就是每天各建一个
  // （放在左下角时常忘了勾，结果十几天建成了一个大项目）
  const [perDateChoice, setPerDateChoice] = useState<boolean | null>(null);
  // 批量建的时候按钮上显示"第几天 / 共几天"，不然十几天下来只有一个转圈
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const openCreate = () => {
    setEditing(null);
    const tplIds = templates?.map((t) => t.id) ?? [];
    const savedTpl = defaultTemplateId(getSavedText(CREATE_TEMPLATE_KEY, ""), tplIds);
    form.setFieldsValue({
      name: "",
      description: "",
      templateId: savedTpl ?? (tplIds.includes(DEFAULT_TEMPLATE_ID) ? DEFAULT_TEMPLATE_ID : undefined),
    });
    // 默认模型跟「每日自动建项」同一套（#60·严 + #83·严 + RF·严），不用每次重选
    const cfgP = autoDaily?.config?.primary_mode || DEFAULT_PRIMARY_MODE;
    const cfgA = autoDaily?.config?.aux_modes?.length ? autoDaily.config.aux_modes : DEFAULT_AUX_MODES;
    setCreateInferMode(cfgP as InferMode);
    setCreateAuxModes([...cfgA]);
    setCreateSelected(new Set());
    setCreateTaskType("ai_assisted");
    // 默认指派给自己（管理员/超管建项目大多是自己先调试），不想要就在下拉里清掉进公共池
    setCreateAssignee(isAdmin ? (userId ?? null) : null);
    setNameAuto(true);
    setPerDate(false);
    setPerDateChoice(null);
    setOpen(true);
  };

  // 选中的样本落在哪些日期目录里 -> 默认项目名
  const defaultNameFor = (ids: Set<number>) => {
    const dates = [...new Set((samples ?? []).filter((s) => ids.has(s.id)).map((s) => s.session_date ?? "未知日期"))].sort();
    if (dates.length === 0) return "";
    if (dates.length === 1) return dates[0];
    if (dates.length === 2) return `${dates[0]}、${dates[1]}`;
    return `${dates[0]}~${dates[dates.length - 1]}（${dates.length}天）`;
  };
  // 同一份数据换个模型再建一个项目（看不同模型在同样数据上的效果）：日期名已经有了，
  // 就自动起「日期 · 模型」，再撞名加 (2)(3)……不用人自己想后缀
  const modelShort = (mode: string) => {
    const flat: { value?: string; label?: unknown }[] = [];
    for (const g of inferOptions as unknown as { value?: string; label?: unknown; options?: { value?: string; label?: unknown }[] }[]) {
      if (g.options) flat.push(...g.options); else flat.push(g);
    }
    const lab = flat.find((o) => o.value === mode)?.label;
    const t = typeof lab === "string" ? lab : String(mode);
    return t.replace("训练记录 ", "").replace(/ · F1 [0-9.]+/, "").replace(/\s+/g, " ").trim();
  };
  const autoName = (ids: Set<number>, mode: string = createInferMode, type: string = createTaskType) => {
    const base = defaultNameFor(ids);
    if (!base) return "";
    const names = new Set((data ?? []).map((p) => p.name));
    if (!names.has(base)) return base;
    const tagged = type === "ai_assisted" ? `${base} · ${modelShort(mode)}` : `${base} · 人工`;
    if (!names.has(tagged)) return tagged;
    let k = 2;
    while (names.has(`${tagged} (${k})`)) k += 1;
    return `${tagged} (${k})`;
  };
  // 选中的样本跨了几天：≥2 天才有「每天各建一个」可选
  const createDateCount = useMemo(
    () => new Set((samples ?? []).filter((x) => createSelected.has(x.id)).map((x) => x.session_date ?? "未知日期")).size,
    [samples, createSelected]
  );
  const applyPerDate = (want: boolean) => {
    if (want === perDate) return;
    setPerDate(want);
    // 分开建的时候名字是每天各自的日期，输入框用不上；但表单的必填校验还在，填个占位让它过
    form.setFieldsValue({ name: want ? "（按日期分别命名）" : autoName(createSelected) });
  };
  useEffect(() => {
    if (!open || editing) return;
    applyPerDate(createDateCount >= 2 && (perDateChoice ?? true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createDateCount, perDateChoice, open, editing]);
  const updateCreateSelected = (updater: (prev: Set<number>) => Set<number>) => {
    setCreateSelected((prev) => {
      const next = updater(prev);
      // 「每天各建一个」时名字由日期决定，别被这里的自动填名盖掉
      if (nameAuto && !perDate) form.setFieldsValue({ name: autoName(next) });
      return next;
    });
  };

  // 这个项目现在的标签是从哪来的。模板那一栏是「套用」动作，不是存着的字段，
  // 打开编辑框只看到一个空下拉，人根本不知道现在用的是哪个
  const [curTpl, setCurTpl] = useState<Awaited<ReturnType<typeof getProjectLabelTemplate>> | null>(null);
  const openEdit = (p: Project) => {
    setEditing(p);
    form.setFieldsValue({ name: p.name, description: p.description ?? "", templateId: undefined });
    setCurTpl(null);
    getProjectLabelTemplate(p.id).then(setCurTpl).catch(() => setCurTpl(null));
    setOpen(true);
  };

  const handleSubmit = async ({ templateId, ...values }: FormValues) => {
    setCreating(true);
    // 新建时记住这次选的模板（清掉了也记，下次就不默认套）；编辑项目那条路不算
    if (!editing) saveText(CREATE_TEMPLATE_KEY, templateId == null ? "none" : String(templateId));
    try {
      let projectId = editing?.id;
      // 每天一个项目：按样本的采集日期分组，一组建一个，名字就用那天的日期。
      // 中间某天失败（比如重名）不影响别的天，最后一起报
      if (!editing && perDate && createSelected.size > 0) {
        const byDate = new Map<string, number[]>();
        for (const smp of samples ?? []) {
          if (!createSelected.has(smp.id)) continue;
          const d = smp.session_date ?? "未知日期";
          byDate.set(d, [...(byDate.get(d) ?? []), smp.id]);
        }
        const entries = [...byDate.entries()].sort();
        const ids: number[] = [];
        const failed: string[] = [];
        let done = 0;
        const oneDay = async ([date, sampleIds]: [string, number[]]) => {
          try {
            const created = await createProject({ name: date, description: values.description });
            ids.push(created.id);
            if (templateId != null) await applyLabelTemplate(templateId, created.id);
            await bulkCreateTasks({
              project_id: created.id,
              sample_ids: sampleIds,
              task_type: createTaskType,
              infer_mode: createTaskType === "ai_assisted" ? createInferMode : null,
              aux_infer_modes: createTaskType === "ai_assisted" ? effectiveAuxModes : [],
              assigned_to: createAssignee ?? undefined,
            });
          } catch (e) {
            failed.push(`${date}（${e instanceof Error ? e.message : String(e)}）`);
          } finally {
            done += 1;
            setBatchProgress(`正在建：${done} / ${entries.length} 天`);
          }
        };
        // 一天一天串着来，十几天就是十几个来回，每个还要插上千行任务，等得很久。
        // 并发几路一起跑；不开太多是怕一次几千行插入把库压住，反而更慢
        const CONCURRENCY = 4;
        setBatchProgress(`正在建：0 / ${entries.length} 天`);
        const queue = [...entries];
        await Promise.all(
          Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
            for (;;) {
              const next = queue.shift();
              if (!next) return;
              await oneDay(next);
            }
          })
        );
        setBatchProgress(null);
        message.success(
          `已建 ${ids.length} 个项目${failed.length ? `，${failed.length} 天失败` : ""}` +
            (createTaskType === "ai_assisted" ? "，AI 预标注已在后台开始" : ""),
          6
        );
        if (failed.length) message.error(`没建成的：${failed.join("；")}`, 10);
        if (createTaskType === "ai_assisted" && ids.length) setTimeout(() => pollPrelabel(ids), 800);
        setOpen(false);
        form.resetFields();
        refresh();
        return;
      }
      if (editing) {
        await updateProject(editing.id, values);
        message.success("已保存");
      } else {
        const created = await createProject(values);
        projectId = created.id;
        message.success("项目已创建");
      }
      if (templateId != null && projectId != null) {
        const r = await applyLabelTemplate(templateId, projectId);
        message.success(`已套用模板，添加 ${r.created} 个标签${r.skipped ? `，跳过已存在的 ${r.skipped} 个` : ""}`);
      }
      if (!editing && projectId != null && createSelected.size > 0) {
        const r = await bulkCreateTasks({
          project_id: projectId,
          sample_ids: [...createSelected],
          task_type: createTaskType,
          infer_mode: createTaskType === "ai_assisted" ? createInferMode : null,
          aux_infer_modes: createTaskType === "ai_assisted" ? effectiveAuxModes : [],
          assigned_to: createAssignee ?? undefined,
        });
        message.success(
          `已导入 ${r.created} 个任务${createTaskType === "ai_assisted" ? "，AI 预标注已在后台开始，进度在项目行里看" : ""}`,
          6
        );
        if (createTaskType === "ai_assisted") setTimeout(() => pollPrelabel([projectId!]), 800);
      }
      setOpen(false);
      form.resetFields();
      refresh();
    } finally {
      setCreating(false);
    }
  };

  // 按日期分组的样本勾选器：新建项目和批量导入共用一套
  const renderSamplePicker = (
    selected: Set<number>,
    setSelected: (updater: (prev: Set<number>) => Set<number>) => void,
    importedIds: Set<number>
  ) => (
    <Collapse
      size="small"
      items={samplesByDate.map(([date, dateSamples]) => {
        const selectable = (dateSamples ?? []).filter((s) => !importedIds.has(s.id));
        const selectedCount = selectable.filter((s) => selected.has(s.id)).length;
        const allSelected = selectable.length > 0 && selectedCount === selectable.length;
        return {
          key: date,
          label: (
            <Space onClick={(e) => e.stopPropagation()}>
              <Checkbox
                indeterminate={selectedCount > 0 && !allSelected}
                checked={allSelected}
                disabled={selectable.length === 0}
                onChange={(e) =>
                  setSelected((prev) => {
                    const next = new Set(prev);
                    for (const s of selectable) {
                      if (e.target.checked) next.add(s.id);
                      else next.delete(s.id);
                    }
                    return next;
                  })
                }
              />
              <span>
                {date}（{dateSamples?.length ?? 0} 个样本
                {selectable.length < (dateSamples?.length ?? 0) && `，${selectable.length} 个可导入`}）
              </span>
            </Space>
          ),
          children: (
            <Space direction="vertical" size={2}>
              {(dateSamples ?? []).map((s) => {
                const imported = importedIds.has(s.id);
                return (
                  <Checkbox
                    key={s.id}
                    disabled={imported}
                    checked={selected.has(s.id)}
                    onChange={(e) =>
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(s.id);
                        else next.delete(s.id);
                        return next;
                      })
                    }
                  >
                    {s.sample_code}
                    {s.is_sensitive && <Tag color="red" style={{ marginLeft: 6 }}>敏感</Tag>}
                    {imported && (
                      <Typography.Text type="secondary" style={{ marginLeft: 6 }}>
                        （已导入）
                      </Typography.Text>
                    )}
                  </Checkbox>
                );
              })}
            </Space>
          ),
        };
      })}
    />
  );

  // 删项目在后台一小批一小批地删（一次删好几个也不会把平台卡死），这里轮询进度
  const [delProg, setDelProg] = useState<DeleteProgress[]>([]);
  const delTimer = useRef<number | null>(null);
  const pollDelete = async () => {
    try {
      const list = await deleteProgress();
      setDelProg(list);
      const active = list.some((x) => x.status === "queued" || x.status === "running");
      if (list.some((x) => x.status === "done")) refresh();
      if (active) {
        delTimer.current = window.setTimeout(pollDelete, 3000);
      } else {
        delTimer.current = null;
        list.filter((x) => x.status === "error").forEach((x) => message.error(`删除「${x.name}」失败：${x.error}`, 8));
      }
    } catch { /* 下次再看 */ }
  };
  useEffect(() => { void pollDelete(); return () => { if (delTimer.current) window.clearTimeout(delTimer.current); }; }, []);
  const handleDelete = async (id: number) => {
    await deleteProject(id);
    message.success("已在后台删除（项目先停用了）；删好几个会排队一个一个删，不会卡住平台", 5);
    refresh();
    if (!delTimer.current) void pollDelete();
  };

  // 指派项目：默认选上次指派给的那个人（一般连着好几个项目都分给同一个实习生）。
  // 那个账号停用 / 删了就不预选，免得指派给一个已经不在的人
  const openAssign = (p: Project) => {
    setAssignTarget(p);
    const last = Number(getSavedText(ASSIGN_USER_KEY, "")) || null;
    setAssignUserId(last != null && users?.some((u) => u.id === last && u.is_active) ? last : null);
    setIncludeClaimed(false);
  };

  const handleAssign = async () => {
    if (!assignTarget) return;
    setAssigning(true);
    try {
      const r = await assignProject(assignTarget.id, assignUserId, includeClaimed);
      // 只记"指派给了谁"；收回指派（留空）不覆盖，下次还是预选上次那个人
      if (assignUserId != null) saveText(ASSIGN_USER_KEY, String(assignUserId));
      message.success(`已指派 ${r.assigned} 个任务${r.skipped ? `，跳过 ${r.skipped} 个` : ""}`);
      setAssignTarget(null);
      refresh();
    } finally {
      setAssigning(false);
    }
  };

  const tasksOf = (projectId: number) => allTasks?.filter((t) => t.project_id === projectId) ?? [];
  const labelCount = (projectId: number) =>
    allLabels?.filter((l) => l.project_id === projectId).length ?? 0;
  // 非管理员拿不到 /users、/samples，优先用任务列表接口自带的 assigned_to_name / sample_code
  const userName = (id: number | null) => {
    if (id == null) return null;
    const fromTask = allTasks?.find((t) => t.assigned_to === id)?.assigned_to_name;
    if (fromTask) return fromTask;
    const u = users?.find((x) => x.id === id);
    return u ? u.display_name || u.username : `#${id}`;
  };
  const { data: dogsList } = useQuery({ queryKey: ["dogs"], queryFn: listDogs, staleTime: 300_000 });
  const dogMetaByKey = useMemo(() => {
    const m = new Map<string, Dog>();
    for (const d of dogsList ?? []) {
      const nm = (d.name || "").trim();
      if (!nm) continue;
      if (d.site) m.set(`${d.site}::${nm}`, d);
      if (!m.has(nm)) m.set(nm, d);
    }
    return m;
  }, [dogsList]);
  const sampleMap = useMemo(() => new Map((samples ?? []).map((s) => [s.id, s])), [samples]);
  const sampleCode = (id: number) =>
    sampleMap.get(id)?.sample_code ?? allTasks?.find((t) => t.sample_id === id)?.sample_code ?? id;
  const durationOf = (id: number) =>
    sampleMap.get(id)?.video_duration_sec ?? allTasks?.find((t) => t.sample_id === id)?.video_duration_sec ?? null;
  // 超级管理员看原始编号，其他人看"哪天 几点~几点"
  const sampleName = (id: number) => sampleDisplayName(String(sampleCode(id)), durationOf(id), role);
  // CSV 行数 0 = 空文件；null 是导入时没统计到，不当成"没数据"
  // 排序记住：任务表常按「片段数 / 样本」排着找活干，切走再回来不用重排
  const taskSort = usePersistedSort("project-tasks-sort");
  // 外层项目表自己的排序记忆。里层任务表早就有了，外层一直没接——
  // 排一次"按项目名（= 日期）降序"，换个页面回来又变回默认，每次都得重排
  // 换了个存储键：以前记住的排序（多半是按 ID）作废一次，大家都回到「项目名倒序 = 最新日期在前」；
  // 之后自己再点别的排序照样记住
  const projectSort = usePersistedSort("projects-sort-v2");
  // 列宽也让人自己拖：「片段」那列内容长短差得远，写死一个宽度总有一头不合适
  // v2：改成「片段列吃剩下的宽度、整表不用横向滚动」，以前拖宽记下来的列宽作废，不然还是会挤出滚动条
  const taskWidth = useResizableColumns("project-tasks-widths-v2");
  const noCsv = (t: Task) => {
    const n = t.imu_row_count ?? samples?.find((s) => s.id === t.sample_id)?.imu_row_count;
    return n === 0;
  };

  const handleCreateTask = async (values: { sample_id: number; task_type: "from_scratch" | "ai_assisted" }) => {
    if (!createForProject) return;
    await createTask({ ...values, project_id: createForProject.id });
    message.success("任务已创建");
    setCreateForProject(null);
    createForm.resetFields();
    refresh();
  };

  // 样本按日期分组，导入任务时按天批量选，跟样本页的分组方式保持一致
  const samplesByDate = useMemo(() => {
    const groups = new Map<string, typeof samples>();
    for (const s of samples ?? []) {
      const key = s.session_date ?? "未知日期";
      (groups.get(key) ?? groups.set(key, []).get(key)!)!.push(s);
    }
    return [...groups.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
  }, [samples]);

  const alreadyImportedIds = useMemo(
    () => new Set(bulkForProject ? tasksOf(bulkForProject.id).map((t) => t.sample_id) : []),
    [bulkForProject, allTasks]
  );

  const openBulkImport = (p: Project) => {
    setBulkForProject(p);
    setBulkSelected(new Set());
    setBulkTaskType("from_scratch");
    setBulkAssignee(null);
  };

  const handleBulkImport = async () => {
    if (!bulkForProject || bulkSelected.size === 0) return;
    setBulkSubmitting(true);
    try {
      const r = await bulkCreateTasks({
        project_id: bulkForProject.id,
        sample_ids: [...bulkSelected],
        task_type: bulkTaskType,
        infer_mode: bulkTaskType === "ai_assisted" ? createInferMode : null,
        assigned_to: bulkAssignee ?? undefined,
      });
      message.success(`已导入 ${r.created} 个任务${r.skipped ? `，跳过已导入过的 ${r.skipped} 个` : ""}`);
      setBulkForProject(null);
      refresh();
    } finally {
      setBulkSubmitting(false);
    }
  };

  // 标注工作台的标签按钮要取任务所属项目的标签，不能把别的项目的混进来
  const labelsOf = (projectId: number): LabelDefinition[] =>
    allLabels?.filter((l) => l.project_id === projectId) ?? [];

  const openWorkspace = (task: Task, readOnly: boolean, projectId: number,
    pick?: { labels?: number[]; cands?: string[]; overlap?: boolean; source?: string }, fromRefresh = false) => {
    // 打开过就算「看过」：列表回来时这一行会带底色和小圆点
    markViewed(userId ?? null, task.id);
    setViewed((prev) => (prev[task.id] ? prev : { ...prev, [task.id]: Date.now() }));
    setLastViewed(task.id);
    setWorkspaceLabels(labelsOf(projectId));
    // 队友可能刚在「标签管理 / 标签模板」里加了类别、改了层级：开工作台时顺手拉一份最新的，
    // 回来直接覆盖（拿到的是这个项目当前的启用标签，跟列表里看到的一致）
    listLabels(projectId).then((fresh) => {
      if (fresh.length) setWorkspaceLabels(fresh);
    }).catch(() => { /* 拉不到就先用缓存那份，不影响标注 */ });
    setWorkspaceSegId(null);
    setWorkspaceReadOnly(readOnly);
    if (pick) {
      // 点了行里某个类别标签：就看这一类，直接跳到它的第一段。
      // 片段列表上次在这个任务里手动选的筛选（刷新用的那份）清掉，不然会盖过这次点的
      try {
        // 点「重叠 N」进来：片段列表直接切到「有重叠的」
        // 点「✓通过 / 退回 / 还没审」进来：来源筛选也一起带上
        if (pick.overlap || pick.source)
          sessionStorage.setItem(`seg-panel:${task.id}`,
            JSON.stringify({ labels: pick.labels ?? [], source: pick.overlap ? "overlap" : pick.source }));
        else sessionStorage.removeItem(`seg-panel:${task.id}`);
      } catch {
        /* 无所谓 */
      }
      setWorkspaceFocusLabels(pick.labels ?? []);
      setWorkspaceFocusCands(pick.cands ?? []);
      setWorkspaceJump(true);
      setWorkspaceTask(task);
      return;
    }
    setWorkspaceJump(false);
    // 片段列表记住的筛选只给「刷新页面回来」用；从列表重新点开就从项目页的筛选开始
    if (!fromRefresh) {
      try {
        // 列表开着「还没审」：进工作台片段列表也直接只列还没审的
        if (filterOf(projectId).unreviewedOnly)
          sessionStorage.setItem(`seg-panel:${task.id}`,
            JSON.stringify({ labels: filterOf(projectId).labels, source: "seg_unreviewed" }));
        else sessionStorage.removeItem(`seg-panel:${task.id}`);
      } catch {
        /* 无所谓 */
      }
    }
    // 列表这一层已经按类别筛过了（比如只看「抓挠」），带进工作台当片段列表的
    // 初始筛选——否则进去看到的是全部类别，还得在片段面板里把同一个筛选再点一遍，
    // 而一份任务动辄几十段，要找的那 3 段抓挠就淹在里面
    setWorkspaceFocusLabels(filterOf(projectId).labels);
    // 候选也一样：按「疑似饮水」筛进来的，疑似片段面板先只看饮水
    setWorkspaceFocusCands(filterOf(projectId).cand ? filterOf(projectId).candLabels : []);
    setWorkspaceTask(task);
  };

  // 从别的页（审核页「全部类别」）点某个类别跳过来：?project=ID&label=饮水 或 &cand=饮水。
  // 展开那个项目，按这个类别筛（label 按大类：子类、没挂父类的「抓挠-头颈耳」都算），
  // 打开任务时工作台的片段列表也就是这一类。只套一次，之后人自己改筛选不会被拉回来
  const [urlParams, setUrlParams] = useSearchParams();
  const urlFilterApplied = useRef(false);
  useEffect(() => {
    if (urlFilterApplied.current || !allTasks || !allLabels) return;
    const pid = Number(urlParams.get("project"));
    const label = urlParams.get("label");
    const cand = urlParams.get("cand");
    if (!pid || (!label && !cand)) return;
    urlFilterApplied.current = true;
    const patch: Partial<TaskFilter> = {};
    if (label) {
      const own = labelsOf(pid).filter((l) => l.display_name === label || l.display_name.startsWith(label + "-"));
      patch.labels = own.map((l) => l.id);
    }
    if (cand) {
      const names = new Set<string>();
      for (const t of tasksOf(pid)) for (const n of Object.keys(t.cand_labels ?? {})) if (currentName(n) === cand || n === cand) names.add(n);
      patch.cand = true;
      patch.candLabels = [...names];
    }
    setFilter(pid, patch);
    setExpandedKeys(() => [pid]);
    const next = new URLSearchParams(urlParams);
    next.delete("project");
    next.delete("label");
    next.delete("cand");
    setUrlParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTasks, allLabels, urlParams]);

  // 刷新页面还能回到打开着的任务（?task=ID），顺便把它所在的项目行展开
  useUrlTask(allTasks, workspaceTask?.id ?? null, (task) => {
    setExpandedKeys(() => [task.project_id]);
    openWorkspace(task, !(task.status === "IN_PROGRESS" && task.locked_by === userId), task.project_id, undefined, true);
  });

  // 只刷这几个任务那几行：整份任务列表要几秒（几千个任务的片段统计），改一个任务没必要全重算。
  // 拉到了就直接替换缓存里那几行，项目行的汇总数也是从这份缓存算的，跟着变
  const refreshTasks = async (ids: number[]) => {
    if (!ids.length) return;
    try {
      const fresh = await listTasksByIds(ids);
      const byId = new Map(fresh.map((t) => [t.id, t]));
      const patch = (old: Task[] | undefined) =>
        old ? old.filter((t) => !ids.includes(t.id) || byId.has(t.id)).map((t) => byId.get(t.id) ?? t) : old;
      qc.setQueriesData<Task[]>({ queryKey: ["tasks", "project"] }, patch);
      qc.setQueryData<Task[]>(["tasks-lite"], patch);
      qc.invalidateQueries({ queryKey: ["projects"] });
    } catch {
      refresh();
    }
  };

  const handleClaimTask = async (id: number) => {
    await claimTask(id);
    message.success("认领成功");
    refreshTasks([id]);
  };


  // 提交之后自己再改（轮次不变，回到标注中）：自己名下的，或者管理员
  const canEditAgain = (t: Task | null) =>
    !!t && ["SUBMITTED", "APPROVED", "REJECTED"].includes(t.status) && (t.assigned_to === userId || isAdmin);
  const handleEditAgain = async (t: Task, open: (t: Task) => void) => {
    const nt = await editAgain(t.id);
    message.success("可以接着改了，改完记得再提交");
    open({ ...t, ...nt });
    refreshTasks([t.id]);
  };

  // 同一个 IMU（同一只狗）按采集时间排的前一个 / 后一个任务。跨项目（跨天）也接得上；
  // 同一个样本出现在好几个项目里的，同一时间只留一个（优先当前这个项目的）
  const clockOf = (t: Task): string | null => {
    const m = /_(\d{8})_(\d{6})/.exec(String(sampleCode(t.sample_id) ?? ""));
    return m ? `${m[1]}${m[2]}` : null;
  };
  const neighborsOf = (task: Task): { prev?: Task; next?: Task } => {
    const imu = imuOf(String(sampleCode(task.sample_id)));
    const me = clockOf(task);
    if (!me || !imu) return {};
    const byClock = new Map<string, Task>();
    for (const t of allTasks ?? []) {
      const c = clockOf(t);
      if (!c || imuOf(String(sampleCode(t.sample_id))) !== imu) continue;
      const had = byClock.get(c);
      if (!had || (had.project_id !== task.project_id && t.project_id === task.project_id)) byClock.set(c, t);
    }
    byClock.set(me, task);
    const keys = [...byClock.keys()].sort();
    const i = keys.indexOf(me);
    return { prev: i > 0 ? byClock.get(keys[i - 1]) : undefined, next: i >= 0 && i < keys.length - 1 ? byClock.get(keys[i + 1]) : undefined };
  };
  // 按钮上写的时间：同一天只写「18:00」，跨天带日期「11-13 00:00」
  const navLabel = (t: Task, cur: Task) => {
    const c = clockOf(t), me = clockOf(cur);
    if (!c) return "";
    const hm = `${c.slice(8, 10)}:${c.slice(10, 12)}`;
    return me && me.slice(0, 8) === c.slice(0, 8) ? hm : `${c.slice(4, 6)}-${c.slice(6, 8)} ${hm}`;
  };
  // 打开前后那个：一律只读（这是翻着找画面用的；编辑中换任务会把没存的改动丢掉，所以编辑时不给这两个按钮）
  const openNeighbor = (t: Task) => openWorkspace(t, true, t.project_id);

  // 行里点类别标签打开：自己正在标的就可编辑，其余只读（跟「查看标注 / 编辑标注」同一个判断）
  const pickOpen = (task: Task, projectId: number, pick: { labels?: number[]; cands?: string[]; overlap?: boolean; source?: string }) =>
    openWorkspace(task, !(task.status === "IN_PROGRESS" && task.locked_by === userId), projectId, pick);

  const handleReleaseTask = async (id: number) => {
    await releaseTask(id);
    message.success("已放弃，任务退回公共池，草稿已保留");
    refreshTasks([id]);
  };

  const handleReopenTask = async (id: number) => {
    await reopenTask(id);
    message.success("已退回重标，上一轮内容已带到新一轮");
    refreshTasks([id]);
  };

  const handleDeleteTask = async (id: number) => {
    await deleteTask(id);
    message.success("任务已删除");
    refresh();
  };

  // 项目下任务按状态汇总，一眼看出进度
  const renderBulkClaim = (p: Project) => {
    // 一个人要领几百个/不干了要退几百个，一个个点太折磨，这里按项目一次搞定。
    // 数字按当前列表算（能领的=待认领且没预指派给别人；能退的=我名下标注中的），
    // 真正以后端 UPDATE...WHERE 的结果为准，有人同时在抢也不会重复
    const claimable = tasksOf(p.id).filter(
      (t) => t.status === "PENDING_ASSIGN" && (t.assigned_to == null || t.assigned_to === userId)
    ).length;
    const releasable = tasksOf(p.id).filter((t) => t.status === "IN_PROGRESS" && t.locked_by === userId).length;
    return (
      <Space size={0} onClick={(e) => e.stopPropagation()}>
        <Popconfirm
          title={`一次认领这 ${claimable} 个待认领任务？`}
          disabled={!claimable}
          onConfirm={async () => {
            const r = await claimAllTasks(p.id);
            message.success(`已认领 ${r.count} 个任务`);
            refresh();
          }}
        >
          <Button size="small" type="link" disabled={!claimable}>
            全部认领{claimable ? ` (${claimable})` : ""}
          </Button>
        </Popconfirm>
        <Popconfirm
          title={`放弃你名下这 ${releasable} 个标注中的任务？草稿会保留，任务退回公共池`}
          disabled={!releasable}
          okButtonProps={{ danger: true }}
          onConfirm={async () => {
            const r = await releaseAllTasks(p.id);
            message.success(`已放弃 ${r.count} 个任务，草稿已保留`);
            refresh();
          }}
        >
          <Button size="small" type="link" danger disabled={!releasable}>
            全部放弃{releasable ? ` (${releasable})` : ""}
          </Button>
        </Popconfirm>
      </Space>
    );
  };

  // 某个任务在指定类别（不传=全部类别）上一共有多少段，"片段"列排序用
  const segCount = (t: Task, labelIds: number[]) => {
    const lc = t.label_counts ?? {};
    const ids = labelIds.length ? labelIds : Object.keys(lc).map(Number);
    return ids.reduce((sum, id) => sum + (lc[id]?.n ?? 0), 0);
  };

  // 「片段」列的排序键。候选（疑似片段）不算片段，只按段数排的话，一个项目里
  // 全是"0 段 + N 条候选"的任务就全部并列，点表头看着毫无反应。所以段数相同再
  // 比待判断的候选数、再比候选总数；点了「疑似片段」筛选时候选优先。
  const segmentsOrder = (a: Task, b: Task, labelIds: number[], candFirst: boolean) => {
    const keys = (t: Task) => {
      const seg = segCount(t, labelIds);
      const pend = t.cand_pending ?? 0;
      const cand = t.cand_count ?? 0;
      return candFirst ? [pend, cand, seg] : [seg, pend, cand];
    };
    const ka = keys(a);
    const kb = keys(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
    return 0;
  };

  const statusSummary = (projectId: number) => {
    const counts: Partial<Record<TaskStatus, number>> = {};
    for (const t of tasksOf(projectId)) counts[t.status] = (counts[t.status] ?? 0) + 1;
    return counts;
  };

  // 项目下这些任务都指派给谁了
  const roleOf = (id: number | null) =>
    id == null ? null : allTasks?.find((t) => t.assigned_to === id)?.assigned_to_role ?? users?.find((u) => u.id === id)?.role ?? null;
  const assigneeSummary = (projectId: number) => {
    const ids = new Set(tasksOf(projectId).map((t) => t.assigned_to));
    const named = [...ids].filter((i): i is number => i != null).map((i) => ({ id: i, name: userName(i) ?? `#${i}`, role: roleOf(i) }));
    const hasUnassigned = ids.has(null);
    const unassignedN = tasksOf(projectId).filter((t) => t.assigned_to == null).length;
    return { named, hasUnassigned, unassignedN };
  };

  return (
    <div>
      <Space style={{ marginBottom: 8 }}>
        {isAdmin && (
          <Button type="primary" onClick={openCreate}>
            新建项目
          </Button>
        )}
        <Button onClick={() => navigate("/blind-gold")}>
          🎯 盲标黄金集
        </Button>
        {PRIVACY_MASK && (maskOnly || (data ?? []).some((p) => p.privacy_mask || p.privacy_mask_at)) && (
          <Button type={maskOnly ? "primary" : "default"} ghost={maskOnly} onClick={toggleMaskOnly}>
            🔒 只看有遮罩的（{(data ?? []).filter((p) => p.privacy_mask || p.privacy_mask_at).length}）
          </Button>
        )}
        {isAdmin && (() => {
          const targets = (data ?? []).filter((p) => p.is_active && (dedupeSel.length === 0 || dedupeSel.includes(p.id)));
          const isRunning = cleanProg?.status === "running";
          return (
            <Popconfirm
              title={dedupeSel.length ? `对勾选的 ${targets.length} 个项目一键批量智能处理？` : `对全部 ${targets.length} 个项目一键批量智能处理？`}
              description={
                <div style={{ maxWidth: 420, lineHeight: 1.6 }}>
                  后台异步执行（不卡页面、实时显示任务进度条，可随时停止），每个任务自动执行 6 步：<br />
                  ① 自动切无信号（三轴全 0 断流处切开并标「无信号」）<br />
                  ② 自动智能挖洞（具体行为 / 未佩戴挖空活动，活动挖空静止）<br />
                  ③ 自动去重（同类重叠合并 + 删父级粗类）<br />
                  ④ 自动合并（间隔 ≤1.5s 相邻同类碎片）<br />
                  ⑤ 再自动去重 → ⑥ 再自动合并 + 终轮智能挖洞<br />
                  <span style={{ opacity: 0.75 }}>类别冲突不动只报个数；只想做某几个项目请先在左边勾选。</span>
                </div>
              }
              okText="后台开始处理"
              disabled={isRunning || targets.length === 0}
              onConfirm={() => void triggerSmartClean(dedupeSel.length ? targets.map((p) => p.id) : null)}
            >
              <Button loading={isRunning} disabled={targets.length === 0}>
                {isRunning
                  ? `智能处理中 ${cleanProg.tasks_done}/${cleanProg.tasks_total || "?"}`
                  : dedupeSel.length
                    ? `一键批量智能处理（勾选的 ${dedupeSel.length} 个）`
                    : "一键批量智能处理（全部项目）"}
              </Button>
            </Popconfirm>
          );
        })()}
        {isAdmin && (
          <Button
            loading={staleLoading}
            type={staleCheck && staleCheck.stale_count > 0 ? "primary" : "default"}
            ghost={!!(staleCheck && staleCheck.stale_count > 0)}
            onClick={() => refreshStaleCheck(true)}
          >
            🔍 检测补传/遗漏{staleCheck && staleCheck.stale_count > 0 ? ` (${staleCheck.stale_count})` : ""}
          </Button>
        )}
        {isAdmin && (() => {
          const cfg = autoDaily?.config;
          const on = !!cfg?.enabled;
          const y = autoDaily?.yesterday;
          const label = !cfg
            ? "自动建项"
            : !on
              ? "自动建项·已关"
              : cfg.running
                ? "自动建项·运行中"
                : y?.existing_project_id
                  ? `自动建项·${y.date.slice(5)}已建`
                  : y?.ready
                    ? `自动建项·${y.date.slice(5)}可建`
                    : `自动建项·等NAS`;
          return (
            <Tooltip title={cfg ? `${on ? "已开启" : "已关闭"}：每天 ${String(cfg.earliest_hour).padStart(2, "0")}:${String(cfg.earliest_minute).padStart(2, "0")} 起每 5 分钟检查一次，前一天数据 NAS 确认传完（字节校验通过、无传输中任务、目录静默 ${cfg.quiet_minutes} 分钟）才自动建项目并跑 AI。${cfg.last_message ? `\n最近：${cfg.last_message}` : ""}` : "读取中"}>
              <Button
                style={on ? { borderColor: "#52c41a", color: "#52c41a" } : undefined}
                loading={autoDailyLoading && !autoDaily}
                onClick={() => { setAutoDailyOpen(true); void loadAutoDaily(); }}
              >
                <Space size={6}>
                  <Switch
                    size="small"
                    checked={on}
                    onClick={(_, e) => e.stopPropagation()}
                    onChange={(v) => void patchAutoDaily({ enabled: v })}
                  />
                  {label}
                </Space>
              </Button>
            </Tooltip>
          );
        })()}
        {/* 现在重点补什么：每人一个，只影响自己。左边菜单的角标、每个项目行的「xx 未通过 / 未审」都按它统计 */}
        <Tooltip title={<div style={{ maxWidth: 360 }}>
          你现在看的重点：{focus?.hint ?? focusName}。左边菜单「项目」上的角标、每个项目行的「{focusName} 未通过 / 未审 / 全部通过」都按它统计。
          这个开关<b>只影响你自己</b>：每个人各看各的，你切了别人那边不会变。没选过的人默认看抓挠。
        </div>}>
          <Space size={6} style={{ marginLeft: 8 }}>
            <Typography.Text type="secondary">现在重点补</Typography.Text>
            {(
              // 一次只盯一类：抓挠 / 舔 / 啃 / 蹭 / 进食 / 饮水 / 嗅闻 / 甩身体，选项多了用下拉，每项说明为什么补它。
              // 每人一个、谁都能切（只影响自己）
              <Select
                size="small"
                popupMatchSelectWidth={false}
                value={focus?.key ?? "scratch"}
                style={{ width: 130 }}
                onDropdownVisibleChange={(o) => o && setFocusOpen(true)}
                options={(() => {
                  const all = focus?.options ?? [{ key: "scratch", name: "抓挠", title: "抓挠", neg: false, labels: ["抓挠"], hint: "" }];
                  const opt = (o: (typeof all)[number]) => ({ value: o.key, label: o.title ?? o.name, title: o.hint, neg: !!o.neg, name: o.name, labels: o.labels });
                  return [
                    { label: "正样本", options: all.filter((o) => !o.neg).map(opt) },
                    { label: "负例（压抓挠误报）", options: all.filter((o) => o.neg).map(opt) },
                  ];
                })()}
                optionRender={(o) => {
                  const d = o.data as { title?: string; neg?: boolean; name?: string; labels?: string[] };
                  const st = poolStat(d.labels ?? (d.name ? [d.name] : []));
                  const sec = st.hours * 3600;
                  return (
                    <div style={{ minWidth: 300 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        {d.neg && <Tag color="red" style={{ marginRight: 0 }}>负例</Tag>}
                        <b>{d.name}</b>
                        <span style={{ marginLeft: "auto", fontSize: 12, color: poolSum && st.n === 0 ? "#cf1322" : "var(--sl-text2)" }}>
                          {poolSum ? `${st.n} 段 · ${fmtDur(sec)}` : "…"}
                        </span>
                      </div>
                      {/* 条子长度 = 数据池里这一类的总时长，跟同组里最长的那类比；有一点点就至少画一小截 */}
                      <div style={{ height: 5, borderRadius: 3, background: "rgba(128,128,128,.16)", margin: "4px 0" }}>
                        <div style={{
                          width: `${poolSum ? (st.n ? Math.max(1.5, Math.min(100, (sec / groupMax(!!d.neg)) * 100)) : 0) : 0}%`,
                          height: "100%", borderRadius: 3,
                          background: d.neg ? "#ff7875" : "#4096ff", transition: "width .2s",
                        }} />
                      </div>
                      <div title={d.title} style={{ fontSize: 11, color: "var(--sl-text2)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {d.title}
                      </div>
                    </div>
                  );
                }}
                onChange={async (v) => {
                  const r = await setLabelFocus(String(v));
                  qc.setQueryData(["label-focus"], r);
                  qc.invalidateQueries({ queryKey: ["label-review"] });
                  message.success(`你这里现在看「${r.title ?? r.name}」（只影响你自己）：${r.hint}`);
                }}
              />
            )}
          </Space>
        </Tooltip>
        {/* 专项待判：给模型调整用的疑似片段（不按「现在重点补」统计，所有类别都算）。
            点了项目列表只剩有专项的项目，点开哪个项目都只看专项任务；再点一下恢复 */}
        {(scratchReview?.spot_total ?? 0) > 0 || specialOnly ? (
          <Tooltip title={<div style={{ maxWidth: 380 }}>
            给模型调整用的「专项」：模型很有把握报了、人工却没标的片段。对着视频判：是漏标的就确认，其实是别的动作就改成别的，
            起止不对 / 几个动作混在一起 / 看不清就选对应的待定。<b>判了就自动记下，不用认领、不用提交</b>，已通过的任务也能直接判。
            <br />点一下：项目列表只剩有专项的项目，点开哪个都只看专项任务；再点一下恢复。
          </div>}>
            <Button size="small" danger={!specialOnly} type={specialOnly ? "primary" : "default"} style={{ marginLeft: 8 }}
              onClick={toggleSpecialOnly}>
              {specialOnly ? "退出专项" : "专项待判"} {scratchReview?.spot_total ?? 0}
              {(() => {
                const by: Record<string, number> = {};
                Object.values(scratchReview?.spot_labels ?? {}).forEach((m) =>
                  Object.entries(m).forEach(([k, n]) => { by[k] = (by[k] ?? 0) + n; }));
                const ks = Object.keys(by);
                return ks.length ? `（${ks.map((k) => `${k} ${by[k]}`).join("、")}）` : "";
              })()}
            </Button>
          </Tooltip>
        ) : null}
        {/* 补标待判：模型在没人标过的时间里很有把握报的抓挠，抽查约 3/4 是漏标的。确认了会写进标注 */}
        {(scratchReview?.fill_total ?? 0) > 0 || fillOnly ? (
          <Tooltip title={<div style={{ maxWidth: 380 }}>
            「补标」：模型在<b>没人标过的时间</b>里很有把握报了抓挠，抽查下来约 3/4 是漏标的真抓挠。
            对着视频判：是抓挠就确认（起止可以先调），会写进标注；不是就拒绝。
            <br />点一下：项目列表只剩有补标的项目，点开哪个都只看有补标待判的任务；再点一下恢复。
          </div>}>
            <Button size="small" type={fillOnly ? "primary" : "default"} style={fillOnly ? { marginLeft: 8 } : { marginLeft: 8, color: "#2f54eb", borderColor: "#2f54eb" }}
              onClick={toggleFillOnly}>
              {fillOnly ? "退出补标" : "补标·抓挠 待判"} {scratchReview?.fill_total ?? 0}
              {fillOnly ? "" : `（${Object.values(scratchReview?.fill ?? {}).filter((n) => n > 0).length} 个项目）`}
            </Button>
          </Tooltip>
        ) : null}
      </Space>
      {isAdmin && cleanProg?.status === "running" && (() => {
        const isCsvPhase = cleanProg.phase === "csv_scan" && (cleanProg.scan_total ?? 0) > 0;
        const pct = isCsvPhase
          ? Math.min(99, Math.round(((cleanProg.scan_done ?? 0) / (cleanProg.scan_total ?? 1)) * 100))
          : (cleanProg.tasks_total ? Math.min(99, Math.round((cleanProg.tasks_done / cleanProg.tasks_total) * 100)) : 0);
        const s = cleanProg.summary;
        const fmtSec = (sec: number) => sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60}秒` : `${sec}秒`;
        return (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 8 }}
            message={
              <Space direction="vertical" size={4} style={{ width: "100%" }}>
                <Space wrap size={12}>
                  <b>{isCsvPhase ? "阶段 1/2：极速并行检测无信号 CSV" : "阶段 2/2：后台智能清洗"}</b>
                  {isCsvPhase ? (
                    <span>CSV <b>{cleanProg.scan_done ?? 0}/{cleanProg.scan_total ?? 0}</b></span>
                  ) : (
                    <>
                      <span>项目 {cleanProg.projects_done}/{cleanProg.projects_total}</span>
                      <span>任务 <b>{cleanProg.tasks_done}/{cleanProg.tasks_total}</b></span>
                    </>
                  )}
                  {cleanProg.current_project && !isCsvPhase && <span>当前：{cleanProg.current_project}</span>}
                  <span>已用 {fmtSec(cleanProg.elapsed_sec)}{cleanProg.eta_sec != null ? ` · 本阶段预计剩余 ${fmtSec(cleanProg.eta_sec)}` : ""}</span>
                </Space>
                <Progress percent={pct} size="small" status="active" style={{ margin: 0 }} />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  已改动 {s.tasks_changed} 个任务 · 无信号切分 {s.zero_carved}（标出 {s.no_signal_added}）· 智能挖洞 {s.carved_motion} · 去重 {s.dedupe_merged + s.removed_parent} · 合并 {s.adj_groups_merged} 组
                </Typography.Text>
              </Space>
            }
            action={
              <Button size="small" danger onClick={() => void segSmartCleanCancel().then(() => message.info("正在停止，当前任务收尾后停下"))}>
                停止
              </Button>
            }
          />
        );
      })()}
      {isAdmin && cleanProg && cleanProg.status !== "running" && cleanProg.status !== "idle" && (
        <Alert
          type={cleanProg.status === "error" ? "error" : cleanProg.status === "cancelled" ? "warning" : "success"}
          showIcon
          closable
          onClose={() => setCleanProg(null)}
          style={{ marginBottom: 8 }}
          message={
            cleanProg.status === "error"
              ? `批量智能处理出错：${cleanProg.error}`
              : `${cleanProg.status === "cancelled" ? "批量智能处理已停止" : "批量智能处理完成"}（处理 ${cleanProg.tasks_done}/${cleanProg.tasks_total} 任务，改动 ${cleanProg.summary.tasks_changed} 个，耗时 ${cleanProg.elapsed_sec}s）`
          }
          description={
            cleanProg.status !== "error" ? (
              <div style={{ fontSize: 12 }}>
                去无信号：检测 {cleanProg.summary.zero_runs} 处断流，切开 {cleanProg.summary.zero_carved} 段，标出「无信号」{cleanProg.summary.no_signal_added} 段 ·
                智能挖洞 {cleanProg.summary.carved_motion} 段 ·
                去重合并 {cleanProg.summary.dedupe_merged} 段 / 删粗类 {cleanProg.summary.removed_parent} 段 ·
                相邻合并 {cleanProg.summary.adj_groups_merged} 组（消掉 {cleanProg.summary.adj_removed} 条碎片）
                {cleanProg.summary.conflicts_left > 0 ? ` · 还剩 ${cleanProg.summary.conflicts_left} 处类别冲突需人工核对` : ""}
              </div>
            ) : undefined
          }
        />
      )}
      {isAdmin && !staleBannerClosed && staleCheck && staleCheck.stale_count > 0 && (
        <Alert
          type="info"
          showIcon
          closable
          onClose={() => setStaleBannerClosed(true)}
          style={{ marginBottom: 8 }}
          message={
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <span>
                🔔 检测到 <b>{staleCheck.stale_count}</b> 个日期项目有<b>补传 / 新入库 / 未跑 AI</b> 数据变动，建议补跑或重跑 AI 辅助标注
              </span>
              <Space size={6}>
                <Button size="small" loading={staleLoading} onClick={() => refreshStaleCheck(true)}>重新检测</Button>
              </Space>
            </div>
          }
          description={
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6, maxHeight: 220, overflowY: "auto" }}>
              {staleCheck.items.map((it) => (
                <div
                  key={it.project_id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 8,
                    padding: "5px 10px",
                    borderRadius: 6,
                    background: "var(--sl-subtle-bg)",
                    border: "1px solid var(--sl-subtle-border)",
                    fontSize: 12,
                  }}
                >
                  <Space size={6} wrap>
                    <b>{it.project_name}</b>
                    {it.collector_pending_files > 0 && (
                      <Tag color="orange" style={{ margin: 0 }}>采集机漏传 {it.collector_pending_files} 个</Tag>
                    )}
                    {it.missing_samples_count > 0 && (
                      <Tag color="blue" style={{ margin: 0 }}>+{it.missing_samples_count} 新样本未入项目</Tag>
                    )}
                    {it.new_unprelabeled_tasks > 0 && (
                      <Tag color="purple" style={{ margin: 0 }}>+{it.new_unprelabeled_tasks} 任务未跑 AI</Tag>
                    )}
                    {it.last_prelabel_at && (
                      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        上次 AI：{it.last_prelabel_at.slice(5)}
                      </Typography.Text>
                    )}
                  </Space>
                  <Space size={6}>
                    {(it.missing_samples_count > 0 || it.new_unprelabeled_tasks > 0) && (
                      <Button
                        size="small"
                        type="primary"
                        loading={syncingProjId === it.project_id}
                        onClick={() => void handleSyncAndPrelabel(it.project_id, it.project_name, false)}
                      >
                        ⚡ 补入并补跑 AI
                      </Button>
                    )}
                    <Button
                      size="small"
                      loading={syncingProjId === it.project_id}
                      onClick={() => void handleSyncAndPrelabel(it.project_id, it.project_name, true)}
                    >
                      🔄 全量重跑 AI
                    </Button>
                  </Space>
                </div>
              ))}
            </div>
          }
        />
      )}
      {isAdmin && !cleanBannerClosed && cleanProg?.status !== "running" && cleanScan && cleanScan.tasks_need_clean > 0 && (
        <Alert
          type="warning"
          showIcon
          closable
          onClose={() => setCleanBannerClosed(true)}
          style={{ marginBottom: 8 }}
          message={
            <span>
              每日自动检测（{cleanScan.scanned_at.slice(5, 16).replace("T", " ")}）：发现 <b>{cleanScan.projects_need_clean}</b> 个项目 / <b>{cleanScan.tasks_need_clean}</b> 个任务可自动清理
              （智能挖洞 <b>{cleanScan.n_carve}</b> 段 · 自动去重 <b>{cleanScan.n_dedupe}</b> 段 · 自动合并 <b>{cleanScan.n_merge}</b> 组
              {cleanScan.n_conflicts > 0 ? ` · 类别冲突 ${cleanScan.n_conflicts} 处` : ""}）
            </span>
          }
          action={
            <Space size={6}>
              <Button size="small" type="primary" onClick={() => void triggerSmartClean(cleanScan.project_ids)}>
                一键处理这 {cleanScan.projects_need_clean} 个项目
              </Button>
              <Button size="small" loading={cleanScanning} onClick={() => void triggerScanNow()}>
                重新检测
              </Button>
            </Space>
          }
        />
      )}
      {fillOnly && (
        <Alert type="info" showIcon style={{ marginBottom: 8 }}
          message={<span>补标模式：只显示有「补标·抓挠」待判的项目（共 {scratchReview?.fill_total ?? 0} 段），点开哪个都只看有补标待判的任务。
            打开任务在「疑似片段」里判，是抓挠就确认（会写进标注）。已通过的任务要先点「继续编辑」。</span>}
          action={<Button size="small" onClick={toggleFillOnly}>退出补标</Button>} />
      )}
      {specialOnly && (
        <Alert type="warning" showIcon style={{ marginBottom: 8 }}
          message={
            <Space direction="vertical" size={6}>
              <span>专项模式：只显示有专项待判的项目，点开哪个都只看专项任务。打开任务直接在「疑似片段」里判，判了自动记下，不用认领、不用提交。</span>
              <Space size={6} wrap>
                <span>先判哪种：</span>
                <Segmented
                  size="small"
                  value={specialKind}
                  onChange={(v) => pickSpecialKind(v as "all" | SpotKind)}
                  options={[
                    { label: "全部", value: "all" },
                    ...(Object.keys(SPOT_KIND) as SpotKind[]).map((k) => ({ label: <Tooltip title={SPOT_KIND[k].tip}>{SPOT_KIND[k].short}</Tooltip>, value: k })),
                  ]}
                />
              </Space>
            </Space>
          }
          action={<Button size="small" onClick={toggleSpecialOnly}>退出专项</Button>} />
      )}
      {delProg.some((x) => x.status === "queued" || x.status === "running") && (
        <Alert type="info" showIcon style={{ marginBottom: 8 }}
          message={<span>后台正在删除：{delProg.filter((x) => x.status === "queued" || x.status === "running").map((x) =>
            x.status === "running" ? `「${x.name}」${x.total ? `${x.done}/${x.total} 个任务` : "准备中"}` : `「${x.name}」排队中`).join("；")}</span>} />
      )}
      <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
        同一批数据在不同业务下要标的东西不一样，所以先建项目，再在项目里建任务、配标签。
        项目之间的标签互不干扰，同一个样本可以同时出现在多个项目里。
        点左侧箭头可以展开看项目下的任务；「指派」可以把整个项目的任务一次性分给某个人。
      </Typography.Paragraph>

      {!specialOnly && !fillOnly && (
        <Segmented
          style={{ marginBottom: 8 }}
          value={projGroup}
          onChange={(v) => { setProjGroup(v as ProjGroup); setPager({ current: 1 }); }}
          options={([
            ["date", "日期项目"], ["test", "模型测试"], ["other", "老数据·其他"], ["all", "全部"],
          ] as [ProjGroup, string][]).map(([k, label]) => ({
            value: k,
            label: `${label} ${(data ?? []).filter((p) => k === "all" || projGroupOf(p.name) === k).length}`,
          }))}
        />
      )}
      <ResizableTable
        storageKey="projects"
        rowKey="id"
        loading={isLoading}
        // 这几列加起来 1210：窄屏（笔记本 1024 / 1366）下宁可横向滚动，也别把
        // 右边的操作按钮裁掉——那些按钮是这一行的主要入口，裁掉就点不到了
        scroll={{ x: 1210 }}
        dataSource={(PRIVACY_MASK && maskOnly ? (data ?? []).filter((p) => p.privacy_mask || p.privacy_mask_at) : data ?? [])
          .filter((p) => !specialOnly || specialOf(p.id) > 0)
          .filter((p) => !fillOnly || fillOf(p.id) > 0)
          // 专项 / 补标模式下不分组：要处理的项目别被藏起来
          .filter((p) => specialOnly || fillOnly || projGroup === "all" || projGroupOf(p.name) === projGroup)}
        rowSelection={isAdmin ? {
          selectedRowKeys: dedupeSel,
          onChange: (keys) => setDedupeSel(keys as number[]),
          getCheckboxProps: (p: Project) => ({ disabled: !p.is_active }),
          columnWidth: 36,
        } : undefined}
        pagination={{
          current: pager.current, pageSize: pager.pageSize, showSizeChanger: true,
          onChange: (current, pageSize) => setPager({ current, pageSize }),
        }}
        // 排序是人的看法，不是页面的初始状态——记住它，下次回来还按上次排的
        onChange={projectSort.onTableChange}
        expandable={{
          // 点行内空白处就能展开，不用非得点最左边那个小箭头
          expandRowByClick: true,
          expandedRowKeys: expandedKeys,
          // 一次只展开一个项目：展开新的就把别的收起来，不然展开几个以后整页都是任务，找不到项目
          onExpand: (expanded, p: Project) => {
            // 专项模式下点开哪个项目，都自动只看有专项待判的任务
            if (expanded && specialOnly) setFilter(p.id, SPECIAL_FILTER);
            if (expanded && fillOnly) setFilter(p.id, FILL_FILTER);
            setExpandedKeys(expanded ? [p.id] : []);
          },
          // 一个任务都没有的项目不给展开箭头，一眼就能看出哪些项目还没建任务
          rowExpandable: (p: Project) => tasksOf(p.id).length > 0,
          // 展开就能看到这个项目下都有哪些任务、分给谁了、做到哪一步了
          expandedRowRender: (p: Project) => {
            const all = tasksOf(p.id);
            // 记住的类别筛选里，有的类别可能已经不在这个项目里了（标签删了重建、标签模板换了、
            // 筛选是在别的项目上选的）。这种 id 下拉框里显示不出来，却会把所有任务都挡掉——
            // 表现就是「整个项目一个任务都看不到，又看不出开了什么筛选」。标签加载完以后把它们去掉
            const f0 = filterOf(p.id);
            const projLabelIds = new Set(labelsOf(p.id).map((l) => l.id));
            const f = allLabels && f0.labels.some((id) => !projLabelIds.has(id))
              ? { ...f0, labels: f0.labels.filter((id) => projLabelIds.has(id)) }
              : f0;
            const counts = statusSummary(p.id);
            const q = f.q.trim().toLowerCase();
            const matchStatus = (t: Task) => {
              if (f.status === "ALL") return true;
              if (f.status === "IN_PROGRESS_STARTED") return t.status === "IN_PROGRESS" && (t.draft_item_count ?? 0) > 0;
              if (f.status === "IN_PROGRESS_EMPTY") return t.status === "IN_PROGRESS" && !(t.draft_item_count ?? 0);
              return t.status === f.status;
            };
            const inProgress = all.filter((t) => t.status === "IN_PROGRESS");
            const startedCount = inProgress.filter((t) => (t.draft_item_count ?? 0) > 0).length;

            // 选中的类别连同它们的子类：选「抓挠」= 抓挠 + 抓挠-头颈耳 + 抓挠-头颈耳-耳/耳后…
            const wantLabelIds = f.labels.length
              ? descendantIds(labelsOf(p.id), f.labels)
              : new Set<number>();
            // 选中类别（含子类）在这个任务里的最长一段 / 合计时长
            const focusDur = (t: Task) => {
              let max = 0, sum = 0, n = 0;
              for (const [lid, c] of Object.entries(t.label_counts ?? {})) {
                if (!wantLabelIds.has(Number(lid))) continue;
                max = Math.max(max, c.max_ms ?? 0);
                sum += c.ms ?? 0;
                n += c.n;
              }
              return { max, sum, n };
            };
            // 重叠数跟着类别筛选走：选了甩头就只数甩头（含子类）里卷进重叠的段
            const overlapOf = (t: Task) => {
              if (!f.labels.length) return t.overlap_count ?? 0;
              let n = 0;
              for (const [lid, c] of Object.entries(t.overlap_by_label ?? {})) if (wantLabelIds.has(Number(lid))) n += c;
              return n;
            };
            const minMs = f.labels.length && f.minSec ? f.minSec * 1000 : 0;
            const focusNames = projLabelNames(p.id, f.labels);
            const matchLabels = (t: Task) => {
              const lc = t.label_counts ?? {};
              if (f.aiPending && !Object.values(lc).some((c) => c.ai_pending > 0)) return false;
              if (f.cand && !(t.cand_pending ?? 0)) return false;
              if (f.spot && !(t.cand_spot_pending ?? 0)) return false;
              if (f.fill && !(t.cand_fill_pending ?? 0)) return false;
              if (f.spot && specialOnly && specialKind !== "all" && !(t.cand_spot_kinds?.[specialKind] ?? 0)) return false;
              // 「含类别」只认**片段**。曾经把候选也算进来过（为了让"一句话找画面
              // 刚写的候选"能被搜到），结果更糟：疑似片段的候选 label_name 就是
              // 「抓挠」，236 个任务全有，筛「抓挠」等于筛了大半个项目，
              // 「哪些任务有抓挠片段」这个问题反而问不出来了。
              // 候选按类别筛是旁边那个「候选类别」的活儿——两件事，两个控件。
              //
              // **选父类要连子类一起**（跟工作台里的片段筛选同一个口径）。
              // 不这样的话，把 30 段「抓挠」细标成「抓挠-头颈耳」之后，项目页筛
              // 「抓挠」就只剩没细标的那些——细标这件事本身会让段"消失"，
              // 而这恰恰是人正要去做的事
              if (f.labels.length && !wantLabelIds.size) return false;
              if (f.labels.length && ![...wantLabelIds].some((id) => (lc[id]?.n ?? 0) > 0)) return false;
              if (f.candLabels.length && !f.candLabels.some((name) => (t.cand_labels?.[name]?.n ?? 0) > 0)) return false;
              // 置信度：选了候选类别就看那几类，没选就看全部类别；有一条待判的够得上就算
              if (f.minConf) {
                const names = f.candLabels.length ? f.candLabels : Object.keys(t.cand_labels ?? {});
                if (!names.some((name) => (t.cand_labels?.[name]?.max_conf ?? 0) * 100 >= f.minConf!)) return false;
              }
              // 时间段：样本编号里的采集开始时间（multicam_20261114_150000…_imu20 → 15 点那一段）
              if (f.hours?.length) {
                const h = hourOfTask(t);
                if (h == null || !f.hours.includes(h)) return false;
              }
              return true;
            };
            // 按 场地 → 狗 → IMU 三级分组：一眼分清每个场地有哪些狗、每只狗戴哪两个 IMU
            const siteOfTask = (t: Task) => {
              const sm = sampleMap.get(t.sample_id);
              const raw = `${sm?.imu_csv_path || ""} ${sm?.video_cam1_path || ""} ${sm?.sample_code || ""}`.toLowerCase();
              if (raw.includes("bolangwang") || raw.includes("博朗旺")) return "佛山博朗旺狗场";
              if (raw.includes("leinuo") || raw.includes("雷诺") || raw.includes("雷喏") || raw.includes("gouchang")) return "深圳雷诺狗场";
              if (raw.includes("yingpeng") || raw.includes("影棚")) return "公司影棚";
              const ik = imuOf(String(sampleCode(t.sample_id)));
              const m = ik.match(/^imu(\d+)$/i);
              if (m && Number(m[1]) <= 8) return "公司影棚";
              return "其他场地";
            };
            const dogOfTask = (t: Task) => {
              const dl = (t.dog_label || "").trim();
              if (dl) {
                const name = dl.replace(/[（(][^）)]*[）)]/g, "").trim();
                if (name) return name;
              }
              return "未绑定";
            };
            const imuOrderNum = (k: string) => {
              const m = k.match(/\d+/);
              return m ? Number(m[0]) : 9999;
            };
            const matchImu = (t: Task) => {
              if (f.imu === "ALL") return true;
              if (f.imu.startsWith("SITE:")) return siteOfTask(t) === f.imu.slice(5);
              if (f.imu.startsWith("DOG:")) {
                const rest = f.imu.slice(4);
                const sep = rest.indexOf("::");
                if (sep >= 0) return siteOfTask(t) === rest.slice(0, sep) && dogOfTask(t) === rest.slice(sep + 2);
                return dogOfTask(t) === rest;
              }
              return imuOf(String(sampleCode(t.sample_id))) === f.imu;
            };
            const noCsvTasks = all.filter(noCsv);
            const unassignedN = all.filter((t) => t.assigned_to == null).length;
            // 片段审核退回了、标注员还没改的（选了类别就只算那几类）
            const segReturnedOf = (t: Task) =>
              Object.entries(t.label_counts ?? {})
                .filter(([lid]) => !f.labels.length || f.labels.includes(Number(lid)))
                .reduce((s2, [, c]) => s2 + (c.returned ?? 0), 0);
            const segReturnedTasks = all.filter((t) => segReturnedOf(t) > 0).length;
            const markedTasks = all.filter((t) => (t.mark_count ?? 0) > 0).length;
            // 谁审核通过的（选了类别就只算那几类）
            const approvedByOf = (t: Task, uid: number) =>
              Object.entries(t.label_counts ?? {})
                .filter(([lid]) => !f.labels.length || wantLabelIds.has(Number(lid)))
                .reduce((s2, [, c]) => s2 + (c.approved_by?.[String(uid)] ?? 0), 0);
            const reviewerStats = (() => {
              const m = new Map<number, { tasks: number; segs: number }>();
              for (const t of all) {
                const per = new Map<number, number>();
                for (const [lid, c] of Object.entries(t.label_counts ?? {})) {
                  if (f.labels.length && !wantLabelIds.has(Number(lid))) continue;
                  for (const [u, n] of Object.entries(c.approved_by ?? {})) per.set(Number(u), (per.get(Number(u)) ?? 0) + n);
                }
                for (const [u, n] of per) {
                  const x = m.get(u) ?? { tasks: 0, segs: 0 };
                  x.tasks += 1; x.segs += n;
                  m.set(u, x);
                }
              }
              return m;
            })();
            const userName = (uid: number) => users?.find((u) => u.id === uid)?.display_name ?? `#${uid}`;
            // 按来源模型统计（选了类别就只算那几类）
            const modelCountOf = (t: Task, mlbl: string) =>
              Object.entries(t.label_counts ?? {})
                .filter(([lid]) => !f.labels.length || wantLabelIds.has(Number(lid)))
                .reduce((s2, [, c]) => s2 + (c.models?.[mlbl] ?? 0), 0);
            const modelStats = (() => {
              const m = new Map<string, { tasks: number; segs: number }>();
              for (const t of all) {
                const per = new Map<string, number>();
                for (const [lid, c] of Object.entries(t.label_counts ?? {})) {
                  if (f.labels.length && !wantLabelIds.has(Number(lid))) continue;
                  for (const [mlbl, n] of Object.entries(c.models ?? {})) per.set(mlbl, (per.get(mlbl) ?? 0) + n);
                }
                for (const [mlbl, n] of per) {
                  const x = m.get(mlbl) ?? { tasks: 0, segs: 0 };
                  x.tasks += 1; x.segs += n;
                  m.set(mlbl, x);
                }
              }
              return m;
            })();
            // 审核时间段：这段时间里审核通过的（叠加「谁审核通过的」）
            const inRange = rangeOf(p.id);
            // 标了「待定」的段数（选了类别就只算那几类，含子类）
            const uncertainOf = (t: Task) =>
              Object.entries(t.label_counts ?? {})
                .filter(([lid]) => !f.labels.length || wantLabelIds.has(Number(lid)))
                .reduce((s2, [, c]) => s2 + (c.uncertain ?? 0), 0);
            // 片段还没审的段数：总段数 - 审核通过 - 已退回（选了类别就只算那几类，含子类）
            const unreviewedOf = (t: Task) =>
              Object.entries(t.label_counts ?? {})
                .filter(([lid]) => !f.labels.length || wantLabelIds.has(Number(lid)))
                .reduce((s2, [, c]) => s2 + Math.max(0, c.n - (c.approved ?? 0) - (c.returned ?? 0) - (c.marked ?? 0)), 0);
            const unreviewedTasks = all.filter((t) => unreviewedOf(t) > 0).length;
            const unreviewedSegs = all.reduce((s2, t) => s2 + unreviewedOf(t), 0);
            const overlapTasks = all.filter((t) => overlapOf(t) > 0).length;
            const uncertainTasks = all.filter((t) => uncertainOf(t) > 0).length;
            const submittedTasks = all.filter((t) => t.status === "SUBMITTED").length;
            const vhData = videoHealthOf(p.id);
            const vhOf = (t: Task) => vhData?.by_sample?.[String(t.sample_id)];
            const vhStatus = (t: Task) => {
              const cams = vhOf(t);
              if (!cams) return { checked: false, bad: false, allBlank: false, hasBlank: false, hasPartial: false, ok: false };
              const vals = Object.values(cams);
              const hasBlank = vals.some((c) => c.verdict === "blank");
              const hasPartial = vals.some((c) => c.verdict === "partial");
              const hasBroken = vals.some((c) => c.verdict === "broken");
              const bad = hasBlank || hasPartial || hasBroken;
              const allBlank = vals.length > 0 && vals.every((c) => c.verdict === "blank" || c.verdict === "broken");
              const ok = vals.length > 0 && vals.every((c) => c.verdict === "ok");
              return { checked: true, bad, allBlank, hasBlank, hasPartial, ok };
            };
            const vhCounts = (() => {
              let bad = 0, allBlank = 0, blank = 0, partial = 0, ok = 0;
              for (const t of all) {
                const st = vhStatus(t);
                if (st.bad) bad++;
                if (st.allBlank) allBlank++;
                if (st.hasBlank) blank++;
                if (st.hasPartial) partial++;
                if (st.ok) ok++;
              }
              return { bad, allBlank, blank, partial, ok };
            })();
            const matchVideoHealth = (t: Task) => {
              if (!f.videoHealth) return true;
              const st = vhStatus(t);
              if (f.videoHealth === "bad") return st.bad;
              if (f.videoHealth === "all_blank") return st.allBlank;
              if (f.videoHealth === "blank") return st.hasBlank;
              if (f.videoHealth === "partial") return st.hasPartial;
              if (f.videoHealth === "ok") return st.ok;
              return true;
            };
            // 先应用除「场地/狗/设备」外的全部筛选，让场地/狗/IMU 栏的数字和显隐实时联动（为 0 的自动隐藏不占位）
            const rowsWithoutImu = all.filter(
              (t) =>
                (!f.noCsv || noCsv(t)) &&
                (!f.unassigned || t.assigned_to == null) &&
                (!f.segReturned || segReturnedOf(t) > 0) &&
                (!f.overlapOnly || overlapOf(t) > 0) &&
                (!f.uncertainOnly || uncertainOf(t) > 0) &&
                (!f.marked || (t.mark_count ?? 0) > 0) &&
                (!f.reviewer || approvedByOf(t, f.reviewer) > 0) &&
                (!f.aiModel || modelCountOf(t, f.aiModel) > 0) &&
                (!inRange || (inRange[String(t.id)]?.n ?? 0) > 0) &&
                (!f.unreviewedOnly || unreviewedOf(t) > 0) &&
                matchVideoHealth(t) &&
                (!minMs || focusDur(t).max >= minMs) &&
                matchStatus(t) &&
                matchLabels(t) &&
                (!q || String(sampleCode(t.sample_id)).toLowerCase().includes(q) || sampleName(t.sample_id).includes(q) || String(t.id) === q)
            );
            const imuCounts = new Map<string, number>();
            type DogImuGroup = { dog: string; total: number; imus: Map<string, number>; minImu: number };
            type SiteDogGroup = { site: string; total: number; dogs: Map<string, DogImuGroup> };
            const siteGroupsMap = new Map<string, SiteDogGroup>();
            for (const t of rowsWithoutImu) {
              const k = imuOf(String(sampleCode(t.sample_id)));
              const st = siteOfTask(t);
              const dg = dogOfTask(t);
              imuCounts.set(k, (imuCounts.get(k) ?? 0) + 1);
              let sg = siteGroupsMap.get(st);
              if (!sg) { sg = { site: st, total: 0, dogs: new Map() }; siteGroupsMap.set(st, sg); }
              sg.total += 1;
              let dgrp = sg.dogs.get(dg);
              if (!dgrp) { dgrp = { dog: dg, total: 0, imus: new Map(), minImu: 9999 }; sg.dogs.set(dg, dgrp); }
              dgrp.total += 1;
              dgrp.imus.set(k, (dgrp.imus.get(k) ?? 0) + 1);
              const ord = imuOrderNum(k);
              if (ord < dgrp.minImu) dgrp.minImu = ord;
            }
            const SITE_ORDER = ["公司影棚", "佛山博朗旺狗场", "深圳雷诺狗场", "其他场地"];
            const siteGroups = [...siteGroupsMap.values()]
              .sort((a, b) => {
                const ia = SITE_ORDER.indexOf(a.site);
                const ib = SITE_ORDER.indexOf(b.site);
                return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
              })
              .map((sg) => ({
                site: sg.site,
                total: sg.total,
                dogs: [...sg.dogs.values()]
                  .sort((a, b) => a.minImu - b.minImu)
                  .map((dg) => ({
                    dog: dg.dog,
                    total: dg.total,
                    imus: sortImuKeys(dg.imus.keys()).map((k) => ({ key: k, count: dg.imus.get(k) ?? 0 })),
                  })),
              }));
            const rows = rowsWithoutImu.filter(matchImu);
            // 现在开着哪些筛选。筛选记在这台电脑上（刷新还在），有的开关在数变成 0 以后会藏起来——
            // 不列出来的话就是「整个项目一个任务都看不到」，又找不到是哪个开关挡住的
            const STATUS_TEXT: Record<string, string> = { PENDING: "待认领", IN_PROGRESS: "标注中", IN_PROGRESS_STARTED: "标注中·已开始",
              IN_PROGRESS_EMPTY: "标注中·没动过", SUBMITTED: "待审核", APPROVED: "已通过", REJECTED: "已驳回" };
            const activeFilters = [
              f.status !== "ALL" && `状态：${STATUS_TEXT[f.status] ?? f.status}`,
              q && `搜索「${q}」`,
              f.labels.length > 0 && `含类别：${projLabelNames(p.id, f.labels).join("、") || "（已删掉的类别）"}`,
              f.aiPending && "只看 AI 待确认",
              f.cand && "有待判断的疑似片段",
              f.spot && "只看有「专项」待判的任务",
              f.fill && "只看有「补标」待判的任务",
              f.candLabels.length > 0 && `候选类别：${f.candLabels.join("、")}`,
              !!f.minConf && `置信度 ≥${f.minConf}%`,
              !!f.hours?.length && `时间段 ${f.hours.map((h) => `${h}点`).join("、")}`,
              f.imu !== "ALL" && (f.imu.startsWith("SITE:") ? `场地 ${f.imu.slice(5)}` : f.imu.startsWith("DOG:") ? `狗 ${f.imu.slice(4).replace("::", "·")}` : `设备 ${f.imu}`),
              f.noCsv && "无 CSV 数据",
              f.unassigned && "只看未指派",
              f.segReturned && "有退回待改",
              f.overlapOnly && "有重叠",
              f.uncertainOnly && "有待定",
              f.marked && "有备忘",
              !!f.reviewer && `${userName(f.reviewer)} 通过的`,
              !!(f.reviewedFrom || f.reviewedTo) && `审核时间 ${f.reviewedFrom ?? "…"} ~ ${f.reviewedTo ?? "…"}`,
              f.unreviewedOnly && "片段还没审",
              f.videoHealth && `视频：${({ bad: "黑屏/异常", all_blank: "全部无画面", blank: "整段黑屏", partial: "部分黑屏", ok: "仅正常画面" } as Record<string, string>)[f.videoHealth] ?? f.videoHealth}`,
              !!minMs && `片段 ≥${f.minSec} 秒`,
            ].filter((x): x is string => !!x);
            const clearFilters = () => setFilter(p.id, {
              status: "ALL", q: "", labels: [], aiPending: false, cand: false, candLabels: [], spot: false, fill: false, minConf: null, hours: [], imu: "ALL",
              noCsv: false, unassigned: false, segReturned: false, overlapOnly: false, uncertainOnly: false, unreviewedOnly: false, minSec: null, marked: false,
              reviewer: null, reviewedFrom: null, reviewedTo: null, videoHealth: null,
            });
            // 项目级各类别汇总：多少段、分布在多少个任务里、多少段还是 AI 待确认——点一下就按这个类别筛
            const projLabels = labelsOf(p.id);
            // 片段汇总：按大类（数含全部细类，点 ▸ 展开）/ 全部标签（老样子平铺），顶上切换
            const labelTotals = buildLabelTotals(projLabels, all, sumOpen, sumFlat);
            const totalPending = labelTotals.filter((x) => sumFlat || x.depth === 0).reduce((s, x) => s + x.pending, 0);
            // 「疑似片段」候选跟上面那些类别并排显示。它不是一个 label，是另一张表，
            // 但对"这个项目还剩多少活"来说是同一个问题，分开放两处反而要人自己去合
            const candTotal = all.reduce((s, t) => s + (t.cand_count ?? 0), 0);
            const candPending = all.reduce((s, t) => s + (t.cand_pending ?? 0), 0);
            const candTasksN = all.filter((t) => (t.cand_count ?? 0) > 0).length;
            // 候选里实有哪些类别、各多少条：二级筛选的选项就是它，条数多的排前面
            const candLabelTotals = (() => {
              const m = new Map<string, { n: number; pending: number }>();
              for (const t of all) {
                for (const [name, c] of Object.entries(t.cand_labels ?? {})) {
                  const e = m.get(name) ?? { n: 0, pending: 0 };
                  e.n += c.n ?? 0;
                  e.pending += c.pending ?? 0;
                  m.set(name, e);
                }
              }
              return [...m.entries()].sort((a, b) => b[1].n - a[1].n);
            })();
            return (
              <>
              {(siteGroups.length > 0 || f.imu !== "ALL") && (() => {
                const SITE_STYLE: Record<string, {
                  accent: string;
                  pillBg: string;
                  pillText: string;
                  rowBg: string;
                  rowBorder: string;
                  cardBg: string;
                  cardBorder: string;
                  imuBg: string;
                  imuBorder: string;
                }> = isDark ? {
                  公司影棚: {
                    accent: "#4096ff", pillBg: "rgba(22,119,255,0.22)", pillText: "#f0f5ff",
                    rowBg: "rgba(22,119,255,0.06)", rowBorder: "rgba(64,150,255,0.28)",
                    cardBg: "rgba(22,119,255,0.11)", cardBorder: "rgba(64,150,255,0.32)",
                    imuBg: "rgba(255,255,255,0.09)", imuBorder: "rgba(145,202,255,0.32)",
                  },
                  佛山博朗旺狗场: {
                    accent: "#36cfc9", pillBg: "rgba(19,194,194,0.22)", pillText: "#e6fffb",
                    rowBg: "rgba(19,194,194,0.06)", rowBorder: "rgba(54,207,201,0.28)",
                    cardBg: "rgba(19,194,194,0.11)", cardBorder: "rgba(54,207,201,0.32)",
                    imuBg: "rgba(255,255,255,0.09)", imuBorder: "rgba(135,232,222,0.32)",
                  },
                  深圳雷诺狗场: {
                    accent: "#ffa940", pillBg: "rgba(250,140,22,0.22)", pillText: "#fff7e6",
                    rowBg: "rgba(250,140,22,0.06)", rowBorder: "rgba(255,169,64,0.28)",
                    cardBg: "rgba(250,140,22,0.11)", cardBorder: "rgba(255,169,64,0.32)",
                    imuBg: "rgba(255,255,255,0.09)", imuBorder: "rgba(255,213,145,0.32)",
                  },
                } : {
                  公司影棚: {
                    accent: "#1677ff", pillBg: "#dbeafe", pillText: "#1d4ed8",
                    rowBg: "#f0f7ff", rowBorder: "#93c5fd",
                    cardBg: "#ffffff", cardBorder: "#93c5fd",
                    imuBg: "#eff6ff", imuBorder: "#bfdbfe",
                  },
                  佛山博朗旺狗场: {
                    accent: "#0d9488", pillBg: "#ccfbf1", pillText: "#0f766e",
                    rowBg: "#f0fdfa", rowBorder: "#5eead4",
                    cardBg: "#ffffff", cardBorder: "#5eead4",
                    imuBg: "#f0fdfa", imuBorder: "#99f6e4",
                  },
                  深圳雷诺狗场: {
                    accent: "#ea580c", pillBg: "#ffedd5", pillText: "#c2410c",
                    rowBg: "#fff7ed", rowBorder: "#fdba74",
                    cardBg: "#ffffff", cardBorder: "#fdba74",
                    imuBg: "#fff7ed", imuBorder: "#fed7aa",
                  },
                };
                const DEFAULT_SITE_STYLE = isDark ? {
                  accent: "#b37feb", pillBg: "rgba(114,46,209,0.22)", pillText: "#f9f0ff",
                  rowBg: "rgba(255,255,255,0.03)", rowBorder: "rgba(255,255,255,0.14)",
                  cardBg: "rgba(255,255,255,0.06)", cardBorder: "rgba(255,255,255,0.16)",
                  imuBg: "rgba(255,255,255,0.09)", imuBorder: "rgba(255,255,255,0.22)",
                } : {
                  accent: "#7c3aed", pillBg: "#ede9fe", pillText: "#6d28d9",
                  rowBg: "#faf5ff", rowBorder: "#c4b5fd",
                  cardBg: "#ffffff", cardBorder: "#c4b5fd",
                  imuBg: "#f5f3ff", imuBorder: "#ddd6fe",
                };
                const SIZE_TAG_COLOR: Record<string, string> = { 大: "volcano", 中: "gold", 小: "geekblue" };
                return (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
                  {f.imu !== "ALL" && rows.length === 0 && (
                    <div style={{ fontSize: 12, color: "#faad14" }}>
                      当前筛选下该设备/狗暂无任务，
                      <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setFilter(p.id, { imu: "ALL" })}>
                        点此切回全部（{rowsWithoutImu.length}）
                      </Button>
                    </div>
                  )}
                  {siteGroups.map((sg, sIdx) => {
                    const st = SITE_STYLE[sg.site] ?? DEFAULT_SITE_STYLE;
                    const siteVal = `SITE:${sg.site}`;
                    const siteActive = f.imu === siteVal;
                    return (
                      <div
                        key={sg.site}
                        style={{
                          display: "flex",
                          alignItems: "stretch",
                          gap: 8,
                          padding: "6px 8px",
                          borderRadius: 7,
                          background: st.rowBg,
                          border: `1px solid ${siteActive ? st.accent : st.rowBorder}`,
                          borderLeft: `4px solid ${st.accent}`,
                        }}
                      >
                        {/* 左侧显眼场地色块（第一行附带「全部」重置按钮） */}
                        <div
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            justifyContent: "center",
                            gap: 4,
                            minWidth: 112,
                            flexShrink: 0,
                          }}
                        >
                          <div
                            onClick={() => setFilter(p.id, { imu: siteActive ? "ALL" : siteVal })}
                            style={{
                              cursor: "pointer",
                              padding: "4px 8px",
                              borderRadius: 5,
                              background: siteActive ? st.accent : st.pillBg,
                              color: siteActive ? (isDark ? "#0b0f14" : "#ffffff") : st.pillText,
                              fontWeight: 700,
                              fontSize: 12,
                              textAlign: "center",
                              userSelect: "none",
                              border: `1px solid ${st.accent}`,
                            }}
                            title={`点击筛选「${sg.site}」全部任务`}
                          >
                            {sg.site}
                            <span style={{ marginLeft: 4, opacity: 0.85, fontWeight: 500 }}>{sg.total}</span>
                          </div>
                          {sIdx === 0 && (
                            <Button
                              size="small"
                              type={f.imu === "ALL" ? "primary" : "default"}
                              onClick={() => setFilter(p.id, { imu: "ALL" })}
                              style={{ fontSize: 11, height: 22 }}
                            >
                              全部 {rowsWithoutImu.length}
                            </Button>
                          )}
                        </div>

                        {/* 右侧：每只狗一张淡色小卡片（上行：狗名+品种+体型；下行：高亮 IMU 按钮） */}
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, flex: 1, alignItems: "stretch" }}>
                          {sg.dogs.map((dg) => {
                            const dVal = `DOG:${sg.site}::${dg.dog}`;
                            const dogActive = f.imu === dVal;
                            const dm = dogMetaByKey.get(`${sg.site}::${dg.dog}`) ?? dogMetaByKey.get(dg.dog);
                            return (
                              <div
                                key={dg.dog}
                                style={{
                                  display: "flex",
                                  flexDirection: "column",
                                  justifyContent: "space-between",
                                  gap: 4,
                                  padding: "4px 7px",
                                  borderRadius: 6,
                                  background: dogActive ? "rgba(250,173,20,0.22)" : st.cardBg,
                                  border: `1px solid ${dogActive ? "#ffc53d" : st.cardBorder}`,
                                  minWidth: 138,
                                }}
                              >
                                <div
                                  onClick={() => setFilter(p.id, { imu: dogActive ? "ALL" : dVal })}
                                  style={{
                                    cursor: "pointer",
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 5,
                                    userSelect: "none",
                                  }}
                                  title={`点击筛选「${dg.dog}」的双项圈（共 ${dg.total} 条）`}
                                >
                                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                    <span style={{ fontSize: 12, fontWeight: 700, color: isDark ? "#ffd666" : "#b45309" }}>{dg.dog}</span>
                                    {dm?.breed && (
                                      <span style={{ fontSize: 11, color: "var(--sl-text2)" }}>{dm.breed}</span>
                                    )}
                                  </span>
                                  {dm?.size && (
                                    <Tag
                                      color={SIZE_TAG_COLOR[dm.size] || "default"}
                                      style={{ margin: 0, fontSize: 10, lineHeight: "15px", padding: "0 4px" }}
                                    >
                                      {dm.size}
                                    </Tag>
                                  )}
                                </div>
                                <div style={{ display: "flex", gap: 4 }}>
                                  {dg.imus.map((im) => {
                                    const imActive = f.imu === im.key;
                                    return (
                                      <span
                                        key={im.key}
                                        onClick={() => setFilter(p.id, { imu: imActive ? "ALL" : im.key })}
                                        style={{
                                          flex: 1,
                                          textAlign: "center",
                                          cursor: "pointer",
                                          padding: "1px 6px",
                                          borderRadius: 4,
                                          fontSize: 11,
                                          lineHeight: "18px",
                                          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                                          background: imActive ? "#722ed1" : st.imuBg,
                                          border: `1px solid ${imActive ? "#b37feb" : st.imuBorder}`,
                                          color: imActive ? "#fff" : "var(--sl-text)",
                                          fontWeight: imActive ? 700 : 600,
                                          userSelect: "none",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        {im.key}
                                        <span style={{ marginLeft: 4, fontWeight: 400, opacity: imActive ? 0.9 : 0.65 }}>
                                          {im.count}
                                        </span>
                                      </span>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
                );
              })()}
              <Space wrap style={{ marginBottom: 8 }}>
                <Radio.Group
                  size="small"
                  optionType="button"
                  value={f.status}
                  onChange={(e) => setFilter(p.id, { status: e.target.value })}
                  options={[
                    { label: `全部 ${all.length}`, value: "ALL" },
                    ...(Object.keys(TASK_STATUS_META) as TaskStatus[]).flatMap((s) => {
                      const meta = TASK_STATUS_META[s];
                      // 每个状态前面一个跟 Tag 同色的色点，一排灰字看着吃力
                      const opt = (text: string, n: number, value: StatusFilter, disabled: boolean) => ({
                        value,
                        disabled,
                        label: (
                          <span style={disabled ? undefined : { color: meta.hex, fontWeight: 500 }}>
                            <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 4, background: meta.hex, marginRight: 5, opacity: disabled ? 0.3 : 1 }} />
                            {text} {n}
                          </span>
                        ),
                      });
                      const base = opt(meta.label, counts[s] ?? 0, s, !counts[s]);
                      if (s !== "IN_PROGRESS" || !counts[s]) return [base];
                      // 标注中再拆成"已有内容 / 还没动手"，找到底哪几个是真的在标
                      return [
                        base,
                        opt("标注中·已有内容", startedCount, "IN_PROGRESS_STARTED", !startedCount),
                        opt("标注中·还没动手", inProgress.length - startedCount, "IN_PROGRESS_EMPTY", inProgress.length === startedCount),
                      ];
                    }),
                  ]}
                />
                <Input.Search
                  size="small"
                  allowClear
                  placeholder="搜样本名 / 任务ID"
                  style={{ width: 240 }}
                  value={f.q}
                  onChange={(e) => setFilter(p.id, { q: e.target.value })}
                />
                <Tooltip title="按片段的类别筛。选父类连子类一起算——选「抓挠」也会带上「抓挠-头颈耳」，跟工作台里那个筛选同一个口径。候选（疑似片段）不在这里，走旁边的「候选类别」">
                  <Select
                    size="small"
                    mode="multiple"
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    placeholder="含类别（含子类）…"
                    style={{ minWidth: 180 }}
                    value={f.labels}
                    onChange={(v) => setFilter(p.id, { labels: v })}
                    options={projLabels.map((l) => ({ value: l.id, label: l.display_name }))}
                  />
                </Tooltip>
                <Checkbox checked={f.aiPending} onChange={(e) => setFilter(p.id, { aiPending: e.target.checked })}>
                  只看有 AI 待确认
                </Checkbox>
                <Tooltip title="只看疑似片段里有一条待判的置信度不低于这个数的任务（选了候选类别就只看那几类）。先判模型比较有把握的">
                  {/* 「置信度≥」原来塞在输入框的 addon 里，宽度一算下来数字只剩二三十像素，
                      填了 60 也看不全。标签挪到框外，框里只放数字，当前的阈值一眼能看见 */}
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <span style={{ fontSize: 12, color: "var(--sl-text2)" }}>置信度≥</span>
                    <InputNumber size="small" min={0} max={100} step={10} style={{ width: 92 }}
                      addonAfter="%" placeholder="不限"
                      value={f.minConf ?? null}
                      onChange={(v) => setFilter(p.id, { minConf: typeof v === "number" && v > 0 ? v : null })} />
                  </span>
                </Tooltip>
                <Tooltip title="按样本的采集时段筛（一个样本一小时），可多选。比如喂食、喝水多在固定时段">
                  <Select
                    size="small"
                    mode="multiple"
                    allowClear
                    maxTagCount={1}
                    placeholder="时间段"
                    style={{ width: 150 }}
                    value={f.hours ?? []}
                    onChange={(v: number[]) => setFilter(p.id, { hours: v })}
                    options={(() => {
                      // 只列这个项目实有的时段，后面带任务数
                      const cnt = new Map<number, number>();
                      for (const t of all) {
                        const h = hourOfTask(t);
                        if (h != null) cnt.set(h, (cnt.get(h) ?? 0) + 1);
                      }
                      const pad = (n: number) => String(n).padStart(2, "0");
                      return [...cnt.entries()].sort((a, b) => a[0] - b[0]).map(([h, n]) => ({
                        value: h, label: `${pad(h)}:00~${pad(h)}:59（${n}）`,
                      }));
                    })()}
                  />
                </Tooltip>
                {(f.labels.length > 0 || (f.cand && f.candLabels.length > 0)) && (
                  <Tooltip title="选了类别（或者按疑似片段类别筛，比如只看疑似饮水）时，任务列表的「片段」一栏默认只显示这几类。勾上就跟原来一样显示所有类别">
                    <Checkbox checked={f.showAllLabels} onChange={(e) => setFilter(p.id, { showAllLabels: e.target.checked })}>
                      片段栏显示全部类别
                    </Checkbox>
                  </Tooltip>
                )}
                {f.labels.length > 0 && (
                  <Tooltip title="只看这几类里最长一段不短于这么多秒的任务；每行写着最长一段和合计多长">
                    <InputNumber size="small" min={0} step={5} value={f.minSec ?? null} placeholder="片段"
                      onChange={(v) => setFilter(p.id, { minSec: v ?? null })} addonAfter="秒以上" style={{ width: 130 }} />
                  </Tooltip>
                )}
                {f.labels.length > 0 && (isAdmin || role === "reviewer") && (
                  <Popconfirm
                    title={`把筛出来的 ${rows.length} 个任务里${f.minSec ? ` ≥${f.minSec} 秒的` : "的全部"}「${focusNames.join("、")}」加入数据池？`}
                    description="只加这几类（含子类），别的类别不动；待定的不进；已在池里的不重复"
                    onConfirm={async () => {
                      const r = await poolAdd({
                        task_ids: rows.map((t) => t.id), label_names: focusNames,
                        min_sec: f.minSec || undefined, source: "all",
                      });
                      message.success(`加入 ${r.added} 段`);
                      refresh();
                    }}
                  >
                    <Button size="small" type="primary" ghost disabled={!rows.length}>
                      {f.minSec ? `≥${f.minSec}s 的` : ""}{focusNames.join("、")}加入数据池
                    </Button>
                  </Popconfirm>
                )}
                {/* 审核最常看的三样：有重叠 / 待审核 / 有待定，做成带颜色的开关，一点就筛 */}
                {(() => {
                  const chip = (on: boolean, n: number, color: string, text: string, tip: string, onClick: () => void) => (
                    <Tooltip title={tip}>
                      <Button size="small" onClick={onClick}
                        style={{ borderColor: color, color: on ? "#fff" : color, background: on ? color : "transparent", fontWeight: on ? 600 : 400 }}>
                        {text} {n}
                      </Button>
                    </Tooltip>
                  );
                  return (
                    <>
                      {chip(!!f.overlapOnly, overlapTasks, "#ff4d4f", "⚠ 有重叠",
                        "片段跟同一轨上别的片段压着（同类重复 / 父子 / 类别冲突）的任务。项目行右边「一键去重」能整个项目一起处理",
                        () => setFilter(p.id, { overlapOnly: !f.overlapOnly }))}
                      {chip(f.status === "SUBMITTED", submittedTasks, "#9254de", "待审核",
                        "标注员提交了、等审核的任务",
                        () => setFilter(p.id, { status: f.status === "SUBMITTED" ? "ALL" : "SUBMITTED" }))}
                      {chip(!!f.unreviewedOnly, unreviewedTasks, "#fa8c16",
                        f.labels.length ? `${focusNames.join("、")}还没审` : "片段还没审",
                        `还有片段没审（不是通过、也不是退回）的任务，共 ${unreviewedSegs} 段。先在上面「含类别」或片段汇总里点一个类别（比如抓挠），就只看这一类还没审的`,
                        () => setFilter(p.id, { unreviewedOnly: !f.unreviewedOnly }))}
                      {chip(!!f.uncertainOnly, uncertainTasks, "#eb2f96", "有待定",
                        "有片段标了「待定」（没画面 / 看不清 / 要细切）的任务。选了类别就只算那几类",
                        () => setFilter(p.id, { uncertainOnly: !f.uncertainOnly }))}
                      <Tooltip title="查看本项目所有被人工改过类别的片段（按修改时间倒序），手快点错类别可一键找回并恢复原类别">
                        <Button
                          size="small"
                          onClick={() => openRelabelModal(p.id, focusNames.length === 1 ? focusNames[0] : null)}
                          style={{ borderColor: "#13c2c2", color: "#13c2c2", background: "transparent" }}
                        >
                          改过类别
                        </Button>
                      </Tooltip>
                    </>
                  );
                })()}
                {(modelStats.size > 0 || !!f.aiModel) && (
                  <Tooltip title="按 AI 预测来源模型筛查任务（选了类别就只看该类别里由这个模型预测的任务，例如单看 RF·严 补漏出来的抓挠）">
                    <Select size="small" allowClear placeholder="来源模型" style={{ minWidth: 165 }}
                      value={f.aiModel ?? undefined}
                      onChange={(v) => setFilter(p.id, { aiModel: (v as string | undefined) ?? null })}
                      options={[...modelStats.entries()].sort((a, b) => b[1].segs - a[1].segs)
                        .map(([mlbl, x]) => ({ value: mlbl, label: `${mlbl}（${x.tasks} 任务 · ${x.segs} 段）` }))} />
                  </Tooltip>
                )}
                {isAdmin && (reviewerStats.size > 0 || !!f.reviewer) && (
                  <Tooltip title="几个人一起审时，只看某个人审核通过的任务（选了类别就只算那几类）。片段那一列会多一个「✓某某 N」，点开就是他通过的那几段；不对的点「撤销通过」或「有问题」">
                    <Select size="small" allowClear placeholder="谁审核通过的" style={{ minWidth: 170 }}
                      value={f.reviewer ?? undefined}
                      onChange={(v) => setFilter(p.id, { reviewer: (v as number | undefined) ?? null })}
                      options={[...reviewerStats.entries()].sort((a, b) => b[1].segs - a[1].segs)
                        .map(([u, x]) => ({ value: u, label: `${userName(u)} 通过的（${x.tasks} 任务 · ${x.segs} 段）` }))} />
                  </Tooltip>
                )}
                {isAdmin && (
                  <Tooltip title="只看这段时间里审核通过过片段的任务（按每一段的审核时间算；可以跟「谁审核通过的」一起用）。片段那一列会多一个「✓这段时间 N」">
                    <DatePicker.RangePicker size="small" allowEmpty={[true, true]} placeholder={["审核从", "审核到"]}
                      value={[f.reviewedFrom ? dayjs(f.reviewedFrom) : null, f.reviewedTo ? dayjs(f.reviewedTo) : null]}
                      onChange={(v) => setFilter(p.id, { reviewedFrom: v?.[0]?.format("YYYY-MM-DD") ?? null, reviewedTo: v?.[1]?.format("YYYY-MM-DD") ?? null })}
                      presets={[
                        { label: "今天", value: [dayjs(), dayjs()] },
                        { label: "昨天", value: [dayjs().subtract(1, "day"), dayjs().subtract(1, "day")] },
                        { label: "最近 7 天", value: [dayjs().subtract(6, "day"), dayjs()] },
                      ]} style={{ width: 230 }} />
                  </Tooltip>
                )}
                {(markedTasks > 0 || f.marked) && (
                  <Tooltip title="片段上打了 🔖 备忘（复合类别要拆 / 边界拿不准 / 画面≠IMU…）的任务：通过了也照样列出来，留着以后处理">
                    <Checkbox checked={!!f.marked} onChange={(e) => setFilter(p.id, { marked: e.target.checked })}>
                      <span style={{ color: "#d48806" }}>🔖 有备忘 {markedTasks}</span>
                    </Checkbox>
                  </Tooltip>
                )}
                {(segReturnedTasks > 0 || f.segReturned) && (
                  <Tooltip title="片段一条条退回（标了有问题）、标注员还没改好的任务。选了类别就只算那几类">
                    <Checkbox checked={f.segReturned} onChange={(e) => setFilter(p.id, { segReturned: e.target.checked })}>
                      <span style={{ color: "#ff4d4f" }}>有退回待改 {segReturnedTasks}</span>
                    </Checkbox>
                  </Tooltip>
                )}
                {(unassignedN > 0 || f.unassigned) && (
                  <Tooltip title="没指派给任何人的任务。多半是认领后超过 48 小时没打开、被自动收回的——行里「指派给」那一列写着原来是谁的">
                    <Checkbox checked={f.unassigned} onChange={(e) => setFilter(p.id, { unassigned: e.target.checked })}>
                      只看未指派 {unassignedN}
                    </Checkbox>
                  </Tooltip>
                )}
                {(vhCounts.bad > 0 || !!f.videoHealth) && (
                  <Select
                    size="small"
                    allowClear
                    placeholder={`视频画面${vhCounts.bad ? ` (黑屏 ${vhCounts.bad})` : ""}`}
                    style={{ width: 165 }}
                    value={f.videoHealth ?? undefined}
                    onChange={(v) => setFilter(p.id, { videoHealth: v ?? null })}
                    options={[
                      { value: "bad", label: `黑屏 / 异常 (${vhCounts.bad})` },
                      { value: "all_blank", label: `全部无画面 (${vhCounts.allBlank})` },
                      { value: "blank", label: `整段黑屏 (${vhCounts.blank})` },
                      { value: "partial", label: `部分黑屏 (${vhCounts.partial})` },
                      { value: "ok", label: `仅正常画面 (${vhCounts.ok})` },
                    ]}
                  />
                )}
                {isAdmin && (noCsvTasks.length > 0 || f.noCsv) && (
                  <>
                    <Checkbox checked={f.noCsv} onChange={(e) => setFilter(p.id, { noCsv: e.target.checked })}>
                      <span style={{ color: "#ff4d4f" }}>无 CSV 数据 {noCsvTasks.length}</span>
                    </Checkbox>
                    <Popconfirm
                      title={`删除这 ${noCsvTasks.length} 个无 CSV 数据的任务？`}
                      description="这些任务的 IMU 文件是空的，打开就报「CSV 没有数据行」，没法标；会一并删掉草稿和审核记录，不可恢复"
                      okButtonProps={{ danger: true }}
                      onConfirm={async () => {
                        const r = await deleteTasksBatch(noCsvTasks.map((t) => t.id));
                        message.success(`已删除 ${r.count} 个任务`);
                        setFilter(p.id, { noCsv: false });
                        refresh();
                      }}
                    >
                      <Button size="small" danger>
                        删除无 CSV 任务
                      </Button>
                    </Popconfirm>
                  </>
                )}
                {taskWidth.hasCustom && (
                  <Tooltip title="列宽是拖出来的，记在这台电脑上。拖乱了点这里回到默认">
                    <Button size="small" type="link" onClick={taskWidth.reset}>
                      恢复列宽
                    </Button>
                  </Tooltip>
                )}
                {activeFilters.length > 0 && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    筛出 {rows.length} 个（{activeFilters.join(" + ")}）
                  </Typography.Text>
                )}
                {activeFilters.length > 0 && (
                  <Button size="small" type={rows.length === 0 ? "primary" : "link"} onClick={clearFilters}>
                    清除筛选
                  </Button>
                )}
              </Space>
              {statsLoadingOf(p.id) && (
                <Typography.Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 8 }}>
                  片段统计加载中…（类别、时长、重叠这些马上就到）
                </Typography.Text>
              )}
              {(labelTotals.length > 0 || candTotal > 0) && (
                // 各类别在这个项目里总共有多少段/在几个任务里，点一个 Tag 就只看含这个类别的任务
                <Space wrap size={4} style={{ marginBottom: 8 }}>
                  <Radio.Group size="small" value={sumFlat ? "flat" : "tree"} onChange={(e) => setSumFlat(e.target.value === "flat")}
                    optionType="button" options={[{ value: "tree", label: "按大类" }, { value: "flat", label: "全部标签" }]} />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    片段汇总{totalPending ? `（AI 待确认 ${totalPending} 段）` : ""}：
                  </Typography.Text>
                  {labelTotals.map(({ label, n, pending, tasksN, okN, retN, depth, hasKids }) => (
                    <Tooltip key={label.id} title={`${n} 段${hasKids ? "（含细类）" : ""}，分布在 ${tasksN} 个任务里${pending ? `，其中 ${pending} 段 AI 待确认` : ""}${okN || retN ? `；片段审核：通过 ${okN}、退回待改 ${retN}、还没审 ${n - okN - retN}` : ""}；点击只看含「${label.display_name}」的任务${hasKids ? "，点 ▸ 展开细类" : ""}`}>
                      <Tag
                        color={label.color ?? undefined}
                        style={{
                          cursor: "pointer", outline: f.labels.includes(label.id) ? "2px solid #1677ff" : undefined,
                          // 细类：缩小一号、虚线边，跟在它的大类后面
                          ...(depth > 0 ? { fontSize: 11, borderStyle: "dashed", opacity: 0.9 } : {}),
                        }}
                        onClick={() =>
                          setFilter(p.id, {
                            labels: f.labels.includes(label.id) ? f.labels.filter((x) => x !== label.id) : [...f.labels, label.id],
                          })
                        }
                      >
                        {hasKids && (
                          <span
                            style={{ marginRight: 4, display: "inline-block", width: 10 }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSumOpen((s) => {
                                const nx = new Set(s);
                                if (nx.has(label.id)) nx.delete(label.id);
                                else nx.add(label.id);
                                return nx;
                              });
                            }}
                          >
                            {sumOpen.has(label.id) ? "▾" : "▸"}
                          </span>
                        )}
                        {depth > 0 ? "└ " : ""}{label.display_name} {n}
                        {pending ? <span style={{ opacity: 0.75 }}>（待确认 {pending}）</span> : null}
                        {/* 片段审核进度：通过几条、退回了还在等标注员改的几条 */}
                        {okN ? <span> · ✓{okN}</span> : null}
                        {retN ? <span style={{ fontWeight: 600 }}> · 退回待改{retN}</span> : null}
                        <span style={{ opacity: 0.6 }}> · {tasksN} 任务</span>
                      </Tag>
                    </Tooltip>
                  ))}
                  {candTotal > 0 && (
                    <Tooltip title={`${candTotal} 条疑似片段候选，分布在 ${candTasksN} 个任务里${candPending ? `，其中 ${candPending} 条还没判断` : "，都判断过了"}；点击只看还有待判断的任务`}>
                      <Tag
                        // 描边而不是实心：它跟左边那些实心的类别 Tag 不是一回事，
                        // 那些是已经成段的标注，这个是还没进片段的候选
                        color="magenta"
                        bordered
                        style={{
                          cursor: "pointer",
                          background: "transparent",
                          outline: f.cand ? "2px solid #1677ff" : undefined,
                        }}
                        onClick={() => setFilter(p.id, { cand: !f.cand })}
                      >
                        疑似片段 {candTotal}
                        {candPending ? <span style={{ opacity: 0.75 }}>（待判断 {candPending}）</span> : null}
                        <span style={{ opacity: 0.6 }}> · {candTasksN} 任务</span>
                      </Tag>
                    </Tooltip>
                  )}
                  {/* 疑似片段的二级筛选。选项**只列这批候选里实有的类别**——项目全量
                      标签里大半一条候选都没有，摆出来只能让人一个个试 */}
                  {candLabelTotals.length > 1 && (
                    <Tooltip title="只看含某几类候选的任务。列出来的就是「疑似片段」里实有的类别和条数，加起来等于候选总数">
                      <Select
                        size="small"
                        mode="multiple"
                        allowClear
                        // 不要 maxTagCount="responsive"：它靠量宽度决定收不收，
                        // 而这一行的宽度是弹的——标签全文显示就撑爆 → 收成「+1...」→
                        // 收完又放得下 → 再展开，一帧一个样地闪。固定宽度 + 固定收几个，
                        // 不量宽度就不会打架
                        maxTagCount={1}
                        placeholder="候选类别…"
                        style={{ width: 190 }}
                        value={f.candLabels}
                        onChange={(v) => setFilter(p.id, { candLabels: v })}
                        // 选中后标签里只留类别名：条数写进去就会撑长标签，
                        // 而条数是给人挑的时候看的，挑完了不用一直占着地方
                        optionLabelProp="title"
                        options={candLabelTotals.map(([name, c]) => ({
                          value: name,
                          title: currentName(name),
                          label: (
                            <span>
                              {currentName(name)}{" "}
                              <span style={{ color: "#999", fontSize: 12 }}>
                                {c.n}
                                {c.pending ? ` / 待判断 ${c.pending}` : ""}
                              </span>
                            </span>
                          ),
                        }))}
                      />
                    </Tooltip>
                  )}
                </Space>
              )}
              <ResizableTable
                storageKey="project-tasks"
                size="small"
                rowKey="id"
                rowClassName={(t: Task) =>
                  t.id === lastViewed ? "task-row-last" : viewed[t.id] ? "task-row-viewed" : ""
                }
                dataSource={rows}
                pagination={(() => {
                  const tp = pager.tasks[p.id] ?? { current: 1, pageSize: 10 };
                  return rows.length > tp.pageSize || tp.pageSize !== 10 ? {
                    current: tp.current, pageSize: tp.pageSize, showSizeChanger: true,
                    onChange: (current: number, pageSize: number) => setPager({ tasks: { ...pager.tasks, [p.id]: { current, pageSize } } }),
                  } : false;
                })()}
                // 只在升/降之间切，不要 antd 默认第三档"取消排序"（看着像乱序）
                sortDirections={["ascend", "descend", "ascend"]}
                locale={{
                  emptyText: all.length ? (
                    <span>
                      {all.length} 个任务都被筛选挡住了：{activeFilters.join(" + ") || "筛选条件"}。
                      <Button size="small" type="link" onClick={clearFilters}>清除筛选，看全部</Button>
                    </span>
                  ) : "这个项目下还没有任务",
                }}
                onChange={taskSort.onTableChange}
                components={taskWidth.components}
                tableLayout={taskWidth.tableLayout}
                // 拖出来的列宽要生效，表格得是固定布局——antd 靠 scroll.x 切过去。
                // x = 100%：表格跟容器一样宽，片段那一列不写宽度、吃剩下的，内容换行——不用左右拖就能一眼看全
                scroll={{ x: "100%" }}
                columns={taskWidth.applyResize<Task>(taskSort.applySort<Task>([
                  {
                    title: "任务ID", dataIndex: "id", width: 88,
                    sorter: (a: Task, b: Task) => a.id - b.id,
                    render: (id: number) => {
                      const at = viewed[id];
                      if (id === lastViewed) {
                        return (
                          <Tooltip title={`上次看的是这个任务${at ? `（${dayjs(at).format("MM-DD HH:mm")}）` : ""}，蓝底标出来了`}>
                            <span>
                              {id} <span style={{ color: "#1677ff", fontSize: 11 }}>●</span>
                            </span>
                          </Tooltip>
                        );
                      }
                      if (!at) return id;
                      return (
                        <Tooltip title={`我看过这个任务（${dayjs(at).format("MM-DD HH:mm")}），黄底`}>
                          <span>
                            {id} <span style={{ color: "#faad14", fontSize: 11 }}>●</span>
                          </span>
                        </Tooltip>
                      );
                    },
                  },
                  {
                    title: "样本",
                    dataIndex: "sample_id",
                    width: 210,
                    // 样本编号里带采集时间，按字符串排就是按采集时间排；默认升序
                    sorter: (a: Task, b: Task) => String(sampleCode(a.sample_id)).localeCompare(String(sampleCode(b.sample_id))),
                    defaultSortOrder: "ascend" as const,
                    render: (id: number, task: Task) => {
                      const s = samples?.find((x) => x.id === id);
                      return (
                        <Space size={4} wrap>
                          <Tooltip title={String(sampleCode(id))}>
                            <span>{sampleName(id)}</span>
                          </Tooltip>
                          <ImuTag task={task} sampleCode={String(sampleCode(id) ?? "")} />
                          <VideoHealthTag projectId={task.project_id} sampleId={id} />
                          {noCsv(task) && (
                            <Tooltip title="IMU CSV 文件是空的，打开工作台会报「CSV 没有数据行」，没法标注，建议删除">
                              <Tag color="red" style={{ marginRight: 0 }}>无CSV</Tag>
                            </Tooltip>
                          )}
                          {s?.is_sensitive && (
                            <Tooltip title={`含敏感隐私信息，只有管理员能看能标${s.sensitive_note ? `：${s.sensitive_note}` : ""}`}>
                              <Tag color="red" style={{ marginRight: 0 }}>敏感</Tag>
                            </Tooltip>
                          )}
                        </Space>
                      );
                    },
                  },
                  {
                    title: "总时长",
                    key: "duration",
                    width: 100,
                    // 按时长排，想先挑短的就点一下
                    sorter: (a: Task, b: Task) => (durationOf(a.sample_id) ?? 0) - (durationOf(b.sample_id) ?? 0),
                    render: (_: unknown, task: Task) => formatDuration(durationOf(task.sample_id)),
                  },
                  {
                    title: "类型",
                    dataIndex: "task_type",
                    width: 120,
                    render: (t: string) => TASK_TYPE_LABEL[t] ?? t,
                  },
                  { title: "轮次", dataIndex: "round_no", width: 50 },
                  {
                    title: "状态",
                    dataIndex: "status",
                    width: 190,
                    render: (s: TaskStatus, task: Task) => (
                      <Space size={4} wrap>
                        <TaskStatusTag status={s} />
                        {/* 🔖 备忘不放在状态这一列：跟「待认领 / 已通过」挨着，容易被当成任务没做完。
                            要找有备忘的任务用上面的「🔖 有备忘」筛选 */}
                        {/* 之前有人标了一半又放弃了，草稿还在，接手的人不用从零开始 */}
                        {s === "PENDING_ASSIGN" && task.has_draft && (
                          <Tag color="gold">有草稿 {task.draft_item_count ?? ""}段</Tag>
                        )}
                        {/* 标注中的分两种：只是认领了进去看了一眼，和已经标了一堆，列表里要能一眼分开 */}
                        {s === "IN_PROGRESS" &&
                          (task.draft_item_count ? (
                            <Tag color="geekblue">已标 {task.draft_item_count} 段</Tag>
                          ) : (
                            <Tag>还没动手</Tag>
                          ))}
                        {/* 被驳回时把审核意见带出来，不用另外去问审核员为什么 */}
                        {s === "REJECTED" && task.review_comment && (
                          <Tooltip title={task.review_comment}>
                            <Tag color="red" style={{ cursor: "help" }}>
                              审核意见
                            </Tag>
                          </Tooltip>
                        )}
                      </Space>
                    ),
                  },
                  {
                    // 选了"含类别"就按选中类别的段数排（想看抓挠最多/最少的任务），
                    // 没选就按总段数排；点表头切换升序/降序
                    title: f.labels.length
                      ? `片段（按${f.labels.map((id) => projLabels.find((l) => l.id === id)?.display_name ?? id).join("+")}排序）`
                      : "片段",
                    // 标题会随「含类别」筛选变，不能拿它当 key——记住的排序会认不出来
                    key: "segments",
                    // 不写宽度：吃掉剩下的，标签多了就换行
                    sorter: (a: Task, b: Task) => segmentsOrder(a, b, f.labels, f.cand),
                    sortDirections: ["descend", "ascend", "descend"],
                    render: (_, task: Task) => {
                      const lc = task.label_counts ?? {};
                      // 选了类别（比如饮水）：默认只显示这几类，并拆开写通过 / 退回 / 还没审各几段——
                      // 要回答的是「每个样本里饮水有几段、审到哪了」，别的类别都是干扰
                      const focus = f.labels.length > 0 && !f.showAllLabels;
                      const inFocus = (l: LabelDefinition) => {
                        for (let cur: LabelDefinition | undefined = l; cur; cur = projLabels.find((x) => x.id === cur!.parent_id)) {
                          if (f.labels.includes(cur.id)) return true;
                          if (cur.parent_id == null) break;
                        }
                        return false;
                      };
                      // 按「疑似片段」类别筛（比如只看疑似饮水）：只显示疑似饮水 + 已经是片段的饮水，
                      // 别的类别、别的疑似片段都是干扰——要回答的是「这个样本里饮水还有几条没判」
                      // 只看专项（专项模式 / 点了「专项 待判」）：片段这一列只留专项那个标签，别的片段、疑似片段都是干扰
                      if (f.spot) {
                        return (
                          <Space size={2} wrap>
                            <CandKindTags task={task} labels={projLabels} specialOnly />
                          </Space>
                        );
                      }
                      // 只看补标（补标模式 / 点了「补标·抓挠 待判」）：片段这一列只留补标那个标签，别的片段、疑似片段都是干扰
                      if (f.fill || fillOnly) {
                        return (
                          <Space size={2} wrap>
                            <CandKindTags task={task} labels={projLabels} fillOnly />
                          </Space>
                        );
                      }
                      const candOnly = !focus && f.cand && f.candLabels.length > 0 && !f.showAllLabels;
                      const sameKind = (name: string) =>
                        f.candLabels.some((c) => name === c || currentName(name) === currentName(c)
                          || name.startsWith(`${currentName(c)}-`));
                      const entries = projLabels.filter((l) => (lc[l.id]?.n ?? 0) > 0 && (!focus || inFocus(l))
                        && (!candOnly || sameKind(l.display_name)));
                      const candN = focus || candOnly ? 0 : task.cand_count ?? 0;
                      const candOnlyN = candOnly
                        ? f.candLabels.reduce((s, name) => s + (task.cand_labels?.[name]?.n ?? 0), 0) : 0;
                      if (!entries.length && !candN && !candOnlyN) return <Typography.Text type="secondary">-</Typography.Text>;
                      if (focus) {
                        return (
                          <Space size={2} wrap>
                            {overlapOf(task) > 0 && (
                            <Tooltip title={`${f.labels.length ? "选中的类别里" : ""}有 ${overlapOf(task)} 段跟同一轨上别的片段重叠（同类重复 / 父子 / 类别冲突）。点一下打开，片段列表只看这些`}>
                              <Tag color="error" style={{ marginRight: 0, cursor: "pointer" }}
                                onClick={() => pickOpen(task, p.id, { overlap: true, labels: f.labels.length ? f.labels : undefined })}>
                                ⚠ 重叠 {overlapOf(task)} 段
                              </Tag>
                            </Tooltip>
                          )}
                          {uncertainOf(task) > 0 && (
                            <Tooltip title={`${f.labels.length ? "选中的类别里" : ""}有 ${uncertainOf(task)} 段标了待定（没画面 / 看不清 / 要细切）`}>
                              <Tag color="magenta" style={{ marginRight: 0 }}>待定 {uncertainOf(task)} 段</Tag>
                            </Tooltip>
                          )}
                          {entries.map((l) => {
                              const c = lc[l.id];
                              const ok = c.approved ?? 0, ret = c.returned ?? 0, mk = c.marked ?? 0;
                              const byWho = Object.entries(c.approved_by ?? {}).map(([u, n]) => `${userName(Number(u))} ${n}`).join("、");
                              const mine = f.reviewer && !inRange ? c.approved_by?.[String(f.reviewer)] ?? 0 : 0;
                              const inRangeN = inRange ? inRange[String(task.id)]?.by_label?.[String(l.id)] ?? 0 : 0;
                              const when = c.approved_first ? (c.approved_first.slice(0, 10) === (c.approved_last ?? "").slice(0, 10)
                                ? `${c.approved_first.slice(5)}~${(c.approved_last ?? "").slice(11)}` : `${c.approved_first.slice(5)} ~ ${(c.approved_last ?? "").slice(5)}`) : "";
                              // 打了备忘的「先放着」，不算还没审；只有勾了「有备忘」筛选才单独露出来
                              const todo = Math.max(0, c.n - ok - ret - mk);
                              return (
                                <Tooltip
                                  key={l.id}
                                  title={`${l.display_name} ${c.n} 段：通过 ${ok}${byWho ? `（${byWho}）` : ""}${when ? `，审核于 ${when}` : ""}、退回给标注员还没改好 ${ret}、你还没审 ${todo}${mk ? `、备忘先放着 ${mk}` : ""}${c.ai_pending ? `；其中 ${c.ai_pending} 段 AI 待确认` : ""}`}
                                >
                                  <Space size={0} style={{ cursor: "pointer" }}>
                                    <Tag color={l.color ?? undefined} style={{ marginRight: 2 }}
                                      onClick={() => pickOpen(task, p.id, { labels: [l.id] })}>{l.display_name} {c.n}</Tag>
                                    {(c.max_ms ?? 0) > 0 && (
                                      <Tag style={{ marginRight: 2 }} color={minMsOf(p.id) && (c.max_ms ?? 0) >= minMsOf(p.id) ? "cyan" : undefined}>
                                        最长 {((c.max_ms ?? 0) / 1000).toFixed(1)}s · 共 {fmtSecShort((c.ms ?? 0) / 1000)}
                                      </Tag>
                                    )}
                                    {/* 每个小标签单独点：只看这一类里通过的 / 退回的 / 还没审的 / AI 待确认的 */}
                                    {ok > 0 && <Tag color="success" style={{ marginRight: 2 }}
                                      onClick={() => pickOpen(task, p.id, { labels: [l.id], source: "seg_approved" })}>✓通过 {ok}</Tag>}
                                    {/* 退回 = 你标了有问题、在等标注员改；未审 = 你还没看过 */}
                                    {ret > 0 && <Tag color="error" style={{ marginRight: 2 }}
                                      onClick={() => pickOpen(task, p.id, { labels: [l.id], source: "flagged" })}>退回·待标注员改 {ret}</Tag>}
                                    {todo > 0 && <Tag style={{ marginRight: 2 }}
                                      onClick={() => pickOpen(task, p.id, { labels: [l.id], source: "seg_unreviewed" })}>还没审 {todo}</Tag>}
                                    {inRangeN > 0 && <Tag color="green" style={{ marginRight: 2 }}
                                      onClick={() => pickOpen(task, p.id, { labels: [l.id], source: f.reviewer ? `seg_approved_by_${f.reviewer}` : "seg_approved" })}>
                                      ✓{f.reviewer ? `${userName(f.reviewer)} ` : ""}这段时间 {inRangeN}</Tag>}
                                    {mine > 0 && <Tag color="green" style={{ marginRight: 2 }}
                                      onClick={() => pickOpen(task, p.id, { labels: [l.id], source: `seg_approved_by_${f.reviewer}` })}>✓{userName(f.reviewer!)} {mine}</Tag>}
                                    {f.marked && mk > 0 && <Tag color="gold" style={{ marginRight: 2 }}
                                      onClick={() => pickOpen(task, p.id, { labels: [l.id], source: "mark" })}>🔖备忘 {mk}</Tag>}
                                    {c.ai_pending > 0 && <Tag color="orange" style={{ marginRight: 2 }}
                                      onClick={() => pickOpen(task, p.id, { labels: [l.id], source: "ai_pending" })}>AI待确认 {c.ai_pending}</Tag>}
                                    {Object.entries(c.models ?? {}).sort((a, b) => b[1] - a[1]).map(([mlbl, mn]) => (
                                      <Tag key={mlbl} color="geekblue" style={{ marginRight: 2 }}
                                        onClick={() => pickOpen(task, p.id, { labels: [l.id] })}>
                                        {mlbl} {mn}
                                      </Tag>
                                    ))}
                                  </Space>
                                </Tooltip>
                              );
                            })}
                          </Space>
                        );
                      }
                      return (
                        <Space size={2} wrap>
                          {!candOnly && overlapOf(task) > 0 && (
                            <Tooltip title={`${f.labels.length ? "选中的类别里" : ""}有 ${overlapOf(task)} 段跟同一轨上别的片段重叠（同类重复 / 父子 / 类别冲突）。点一下打开，片段列表只看这些`}>
                              <Tag color="error" style={{ marginRight: 0, cursor: "pointer" }}
                                onClick={() => pickOpen(task, p.id, { overlap: true, labels: f.labels.length ? f.labels : undefined })}>
                                ⚠ 重叠 {overlapOf(task)} 段
                              </Tag>
                            </Tooltip>
                          )}
                          {!candOnly && uncertainOf(task) > 0 && (
                            <Tooltip title={`${f.labels.length ? "选中的类别里" : ""}有 ${uncertainOf(task)} 段标了待定（没画面 / 看不清 / 要细切）`}>
                              <Tag color="magenta" style={{ marginRight: 0 }}>待定 {uncertainOf(task)} 段</Tag>
                            </Tooltip>
                          )}
                          {entries.map((l) => {
                            const c = lc[l.id];
                            return (
                              <Tooltip key={l.id} title={`${c.ai_pending ? `${c.n} 段，其中 ${c.ai_pending} 段 AI 待确认` : `${c.n} 段`}。点一下打开，只看这一类，从第一段开始循环`}>
                                <Tag color={l.color ?? undefined} style={{ marginRight: 0, cursor: "pointer" }}
                                  onClick={() => pickOpen(task, p.id, { labels: [l.id] })}>
                                  {l.display_name} {c.n}
                                  {c.ai_pending ? <span style={{ opacity: 0.7 }}>/{c.ai_pending}待确认</span> : null}
                                </Tag>
                              </Tooltip>
                            );
                          })}
                          {candN > 0 && (
                            <Tooltip
                              title={
                                (task.cand_pending ?? 0)
                                  ? `${candN} 条疑似片段候选，其中 ${task.cand_pending} 条还没判断——它们不算片段，打开工作台在「疑似片段」里逐条确认或排除`
                                  : `${candN} 条疑似片段候选，都判断过了`
                              }
                            >
                              <Tag color="magenta" bordered style={{ marginRight: 0, background: "transparent", cursor: "pointer" }}
                                onClick={() => pickOpen(task, p.id, { cands: Object.keys(task.cand_labels ?? {}) })}>
                                疑似片段 {candN}
                                {(task.cand_pending ?? 0) ? <span style={{ opacity: 0.7 }}>/{task.cand_pending}待判断</span> : null}
                              </Tag>
                            </Tooltip>
                          )}
                          {/* 疑似片段里各类别各几条，不用点进工作台就知道有没有舔 / 吠叫… */}
                          <CandKindTags task={task} labels={projLabels} onPick={(name) => pickOpen(task, p.id, { cands: [name] })}
                            only={candOnly ? f.candLabels : undefined} />
                        </Space>
                      );
                    },
                  },
                  {
                    title: "指派给",
                    dataIndex: "assigned_to",
                    width: 150,
                    render: (id: number | null, task: Task) => {
                      if (id != null) return <UserTag name={userName(id) ?? `#${id}`} role={roleOf(id)} me={id === userId} />;
                      // 认领后太久没打开被定时任务收回的：写清原来是谁的、什么时候收回的。
                      // 只写「未指派」的话，人会以为是自己漏指派了
                      if (task.reclaimed_from != null) {
                        const who = task.reclaimed_from_name ?? userName(task.reclaimed_from) ?? `#${task.reclaimed_from}`;
                        return (
                          <Tooltip title={`原来是 ${who} 的，认领后 48 小时没打开，${task.reclaimed_at ? dayjs(task.reclaimed_at).format("MM-DD HH:mm") : ""} 被自动收回。草稿还在，重新认领或指派就能接着标`}>
                            <Tag color="orange">超时收回 · 原 {who}</Tag>
                          </Tooltip>
                        );
                      }
                      return <Typography.Text type="secondary">未指派</Typography.Text>;
                    },
                  },
                  {
                    title: "操作",
                    width: 190,
                    render: (_, task: Task) => {
                      // 自己锁着的进行中任务能改；管理员 / 超管不受锁限制，别人标到一半的也能直接进去改
                      const ownLock = task.status === "IN_PROGRESS" && task.locked_by === userId;
                      const editable = ownLock || (isAdmin && task.status === "IN_PROGRESS");
                      return (
                        <Space size={[4, 2]} wrap>
                          {/* 认领 = 领到自己名下来标（不是审核）。已经指派给别人的领不到，不显示，
                              不然点了只会报错、还让人以为认领是"我来看看" */}
                          {task.status === "PENDING_ASSIGN" && (task.assigned_to == null || task.assigned_to === userId) && (
                            <Tooltip title="认领 = 把这个任务领到你名下，你自己来标。只是看看 / 审核不用认领，点「查看标注」">
                              <Button size="small" onClick={() => handleClaimTask(task.id)}>
                                认领
                              </Button>
                            </Tooltip>
                          )}
                          <Button
                            size="small"
                            type="link"
                            onClick={() => openWorkspace(task, !editable, p.id)}
                          >
                            {editable ? "编辑标注" : "查看标注"}
                          </Button>
                          {canEditAgain(task) && (
                            <Tooltip title="提交之后再改：回到「标注中」，轮次和片段不变，改完再提交">
                              <Button size="small" type="link"
                                onClick={() => handleEditAgain(task, (t) => openWorkspace(t, false, p.id))}>
                                继续编辑
                              </Button>
                            </Tooltip>
                          )}
                          {ownLock && (
                            <Popconfirm
                              title="放弃任务"
                              description="退回公共池，别人可以接手；已经标的内容会保留成草稿，不会丢"
                              onConfirm={() => handleReleaseTask(task.id)}
                            >
                              <Button size="small" type="link">
                                放弃
                              </Button>
                            </Popconfirm>
                          )}
                          {(isAdmin || role === "reviewer" || task.assigned_to === userId) &&
                            (task.status === "APPROVED" || task.status === "REJECTED") && (
                              <Popconfirm
                                title="退回重标"
                                description="轮次+1，这一轮的标注内容会原样带到新一轮，任务回到待认领"
                                onConfirm={() => handleReopenTask(task.id)}
                              >
                                <Button size="small" type="link">
                                  退回重标
                                </Button>
                              </Popconfirm>
                            )}
                          {(isAdmin || role === "reviewer") && (() => {
                            // 数据池：看过觉得行就整份加入；已经在池里的显示几段、可以移出
                            const lc = Object.values(task.label_counts ?? {});
                            const n = lc.reduce((a, c) => a + c.n, 0);
                            const inPool = lc.reduce((a, c) => a + (c.pool ?? 0), 0);
                            if (!n) return null;
                            return (
                              <>
                                {inPool < n && (
                                  <Popconfirm
                                    title={filterOf(p.id).labels.length
                                      ? `只把「${projLabelNames(p.id, filterOf(p.id).labels).join("、")}」${filterOf(p.id).minSec ? `里 ≥${filterOf(p.id).minSec} 秒的` : ""}加入数据池？`
                                      : "这个任务整份加入数据池？"}
                                    description={filterOf(p.id).labels.length
                                      ? "按上面选的类别 / 秒数只加这一部分，别的类别不动；待定的不进"
                                      : `当前 ${n} 段（待定的不进）。之后片段再被改，会自动出池`}
                                    onConfirm={async () => {
                                      const fl = filterOf(p.id);
                                      const r = await poolAdd(fl.labels.length
                                        ? { task_ids: [task.id], label_names: projLabelNames(p.id, fl.labels), min_sec: fl.minSec || undefined, source: "all" }
                                        : { task_ids: [task.id], source: "all" });
                                      message.success(`加入 ${r.added} 段`);
                                      refreshTasks([task.id]);
                                    }}
                                  >
                                    <Button size="small" type="link">
                                      {inPool ? `加入数据池（已 ${inPool}/${n}）` : "加入数据池"}
                                    </Button>
                                  </Popconfirm>
                                )}
                                {inPool > 0 && (
                                  <Popconfirm
                                    title="这个任务的片段移出数据池？"
                                    onConfirm={async () => {
                                      const r = await poolRemove({ task_ids: [task.id] });
                                      message.success(`移出 ${r.removed} 段`);
                                      refreshTasks([task.id]);
                                    }}
                                  >
                                    <Button size="small" type="link">
                                      <Tag color="gold" style={{ marginRight: 0 }}>★ 池 {inPool}</Tag>
                                    </Button>
                                  </Popconfirm>
                                )}
                              </>
                            );
                          })()}
                          {isAdmin && task.status === "APPROVED" && (
                            <Popconfirm
                              title="退回待审核"
                              description="原样退回：轮次、片段、标注员都不变，只是从「已通过」回到「待审核」，可以重新审 / 驳回"
                              onConfirm={async () => {
                                await unapprove({ taskIds: [task.id] });
                                message.success("已退回待审核");
                                refreshTasks([task.id]);
                              }}
                            >
                              <Button size="small" type="link">
                                退回待审核
                              </Button>
                            </Popconfirm>
                          )}
                          {isAdmin && (
                            <Popconfirm
                              title="删除任务"
                              description="会一并删掉该任务下的标注草稿和审核记录，不可恢复"
                              okButtonProps={{ danger: true }}
                              onConfirm={() => handleDeleteTask(task.id)}
                            >
                              <Button size="small" danger type="link">
                                删除
                              </Button>
                            </Popconfirm>
                          )}
                        </Space>
                      );
                    },
                  },
                ]))}
              />
              </>
            );
          },
        }}
        columns={projectSort.applySort<Project>([
          { title: "ID", dataIndex: "id", width: 60, sorter: (a: Project, b: Project) => a.id - b.id },
          {
            title: "项目名",
            key: "name",
            width: 260,   // 说明那一列撤了，宽度还给项目名——导入的项目名很长
            // 不省略：名字是「日期 · 任务号 · 轴数 · …」，截断后连是哪个任务都看不出来，
            // 宁可折成两行（列宽的账见下面 scroll.x）
            sorter: (a: Project, b: Project) => a.name.localeCompare(b.name),
            sortDirections: ["descend", "ascend", "descend"],
            // 默认按项目名（= 日期）倒序：最新那天在最上面
            defaultSortOrder: "descend" as const,
            // 说明挪到项目名的悬浮提示里，不单占一列。
            // 那一列 180px 装不下一句话，永远是「从 L…」这种截断，占着位置又
            // 什么都没说清楚；而说明本来就不是每行都要看的东西，需要时鼠标
            // 放上去就有。腾出来的宽度给右边的任务进度，那个才是天天在看的。
            render: (_, p: Project) => {
              const pm = prelabelProgress[p.id]?.models;
              const modelTip = pm?.primary ? (
                <div style={{ minWidth: 310, maxWidth: 400, fontSize: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingBottom: 6, marginBottom: 6, borderBottom: "1px solid rgba(255,255,255,0.12)", color: "#cbd5e1", fontSize: 11.5 }}>
                    <span style={{ fontWeight: 700, color: "#f8fafc" }}>🤖 模型组合明细</span>
                    <span>1 主{(pm.aux ?? []).length > 0 ? ` + ${pm.aux.length} 辅` : "（单模型）"}</span>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ padding: "6px 8px", borderRadius: 6, background: "rgba(59,130,246,0.14)", borderLeft: "3px solid #60a5fa" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: 10.5, fontWeight: 700, padding: "0 5px", borderRadius: 3, background: "#2563eb", color: "#fff" }}>主模型</span>
                          <b style={{ color: "#fff", fontSize: 12.5 }}>{pm.primary.model_full || pm.primary.label}</b>
                        </span>
                        {pm.primary.at && <span style={{ fontSize: 11, color: "#94a3b8", whiteSpace: "nowrap" }}>{pm.primary.at}</span>}
                      </div>
                      <div style={{ marginTop: 4, fontSize: 11.5, color: "#cbd5e1", display: "flex", flexWrap: "wrap", gap: "2px 10px" }}>
                        {pm.primary.postproc && <span>后处理：<b style={{ color: "#93c5fd", fontWeight: 600 }}>{pm.primary.postproc}</b></span>}
                        {pm.primary.model_file && <span style={{ color: "#94a3b8" }}>{pm.primary.model_file}</span>}
                        {pm.primary.succeeded ? <span>成功 {pm.primary.succeeded} 个</span> : null}
                      </div>
                    </div>
                    {(pm.aux ?? []).map((a, idx) => (
                      <div key={idx} style={{ padding: "6px 8px", borderRadius: 6, background: "rgba(168,85,247,0.14)", borderLeft: "3px solid #c084fc" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            <span style={{ fontSize: 10.5, fontWeight: 700, padding: "0 5px", borderRadius: 3, background: "#7c3aed", color: "#fff" }}>辅·{a.kind}</span>
                            <b style={{ color: "#fff", fontSize: 12.5 }}>{a.model_full || a.label}</b>
                          </span>
                          {a.at && <span style={{ fontSize: 11, color: "#94a3b8", whiteSpace: "nowrap" }}>{a.at}</span>}
                        </div>
                        <div style={{ marginTop: 4, fontSize: 11.5, color: "#cbd5e1", display: "flex", flexWrap: "wrap", gap: "2px 10px" }}>
                          {a.postproc && <span>后处理：<b style={{ color: "#d8b4fe", fontWeight: 600 }}>{a.postproc}</b></span>}
                          {a.model_file && <span style={{ color: "#94a3b8" }}>{a.model_file}</span>}
                          {a.succeeded ? <span>成功 {a.succeeded} 个</span> : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null;
              return (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <Space wrap size={4}>
                <Tooltip title={p.description || undefined}>
                  <strong style={p.description ? { cursor: "help" } : undefined}>{p.name}</strong>
                </Tooltip>
                {!p.is_active && <Tag>已停用</Tag>}
                {!PRIVACY_MASK ? null : p.privacy_mask ? (
                  <Tooltip title="隐私遮罩开着：除超级管理员外，这个项目的视频只看得到狗身上的画面">
                    <Tag color="green">🔒 遮罩·开</Tag>
                  </Tooltip>
                ) : p.privacy_mask_at && role === "super_admin" ? (
                  <Tooltip title={`做过遮罩（${dayjs(p.privacy_mask_at).format("MM-DD HH:mm")}），开关关着：大家还看原画面。右边「隐私遮罩」里打开`}>
                    <Tag color="blue">🔒 遮罩·关</Tag>
                  </Tooltip>
                ) : null}
                {(returnedSegs.byProject[p.id] ?? 0) > 0 && (
                  <Tooltip title="审核退回给你、还没改好的片段。点一下去「退回的片段」逐条改">
                    <Badge
                      count={`退回 ${returnedSegs.byProject[p.id]}`}
                      style={{ cursor: "pointer" }}
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate("/segment-review");
                      }}
                    />
                  </Tooltip>
                )}
              </Space>
              {(() => {
                const ppRow = prelabelProgress[p.id];
                const hasFail = ppRow && ppRow.status !== "running" && (ppRow.failed ?? 0) > 0;
                const isCancelled = ppRow && ppRow.status === "cancelled";
                const isErr = ppRow && ppRow.status === "error";
                if (!pm?.primary && !hasFail && !isCancelled && !isErr) return null;
                const failTip = (
                  <div style={{ fontSize: 12, lineHeight: 1.5, maxWidth: 360 }}>
                    <div><b>上次 AI 预标注未完全成功</b>（成功 {ppRow?.succeeded ?? 0} / 失败 {ppRow?.failed ?? 0} / 共 {ppRow?.total ?? 0}）</div>
                    {ppRow?.error_message && <div style={{ color: "#fca5a5" }}>{ppRow.error_message}</div>}
                    {(ppRow?.failure_reasons ?? []).slice(0, 3).map((r, i) => (
                      <div key={i} style={{ color: "#fca5a5", wordBreak: "break-all" }}>• {r}</div>
                    ))}
                    <div style={{ opacity: 0.8, marginTop: 4 }}>点击直接打开 AI 预标注窗口补跑</div>
                  </div>
                );
                return (
                  <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                    {pm?.primary && (
                      <Tooltip title={modelTip} overlayStyle={{ maxWidth: 440 }} overlayInnerStyle={{ padding: "10px 12px" }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap", cursor: "help" }}>
                          <Tag color="geekblue" style={{ margin: 0, fontSize: 11, lineHeight: "17px", padding: "0 5px", borderRadius: 4 }}>
                            主 {pm.primary.label}
                          </Tag>
                          {(pm.aux ?? []).map((a, idx) => (
                            <Tag key={idx} color="purple" style={{ margin: 0, fontSize: 11, lineHeight: "17px", padding: "0 5px", borderRadius: 4 }}>
                              +{a.kind} {a.label}
                            </Tag>
                          ))}
                        </span>
                      </Tooltip>
                    )}
                    {hasFail && (
                      <Tooltip title={failTip}>
                        <Tag
                          color="error"
                          style={{ margin: 0, fontSize: 11, lineHeight: "17px", padding: "0 5px", borderRadius: 4, cursor: "pointer" }}
                          onClick={(e) => { e.stopPropagation(); setPrelabelTarget(p); }}
                        >
                          ⚠ 失败 {ppRow.failed}
                        </Tag>
                      </Tooltip>
                    )}
                    {isCancelled && (
                      <Tooltip title={failTip}>
                        <Tag
                          color="warning"
                          style={{ margin: 0, fontSize: 11, lineHeight: "17px", padding: "0 5px", borderRadius: 4, cursor: "pointer" }}
                          onClick={(e) => { e.stopPropagation(); setPrelabelTarget(p); }}
                        >
                          ⏸ 中断 {ppRow.succeeded}/{ppRow.total}
                        </Tag>
                      </Tooltip>
                    )}
                    {isErr && !hasFail && (
                      <Tooltip title={failTip}>
                        <Tag
                          color="error"
                          style={{ margin: 0, fontSize: 11, lineHeight: "17px", padding: "0 5px", borderRadius: 4, cursor: "pointer" }}
                          onClick={(e) => { e.stopPropagation(); setPrelabelTarget(p); }}
                        >
                          ✖ 预标出错
                        </Tag>
                      </Tooltip>
                    )}
                  </div>
                );
              })()}
              </div>
              );
            },
          },
          {
            title: "任务",
            width: 270,
            render: (_, p: Project) => {
              const counts = statusSummary(p.id);
              const total = tasksOf(p.id).length;
              if (!total) return <Typography.Text type="secondary">0</Typography.Text>;
              const pp = prelabelProgress[p.id];
              return (
                // 进度块单独占一行，别跟"共 N"和状态 Tag 混在同一个 wrap 的 Space 里
                // ——混在一起时"共 N"会被挤到进度条右边，看着像显示错了
                <div>
                  {pp?.status === "running" && pp.queued && (
                    <Tooltip title="同时最多 2 个项目在跑 AI 预标注（一次建十几个项目时全一起跑会把 AI 服务和数据库都压垮、全部超时），前面的跑完自动轮到">
                      <Tag color="gold" style={{ marginBottom: 4 }}>AI 预标注排队中</Tag>
                    </Tooltip>
                  )}
                  {pp?.status === "running" && !pp.queued && (
                    <Tooltip
                      title={`${pp.current_sample_code ?? ""}
成功 ${pp.succeeded} · 跳过 ${pp.skipped} · 失败 ${pp.failed} · 等 AI 共 ${fmtClock(pp.ai_wait_sec)}`}
                    >
                      <div style={{ marginBottom: 4 }} onClick={(e) => e.stopPropagation()}>
                        <Progress
                          size="small"
                          status="active"
                          percent={pp.total ? Math.round((pp.processed / pp.total) * 100) : 0}
                          format={() => `AI ${pp.processed}/${pp.total}`}
                        />
                        {/* 已用时长从 0 秒精确计，跑完就知道总共花了多久；剩余时间按已完成
                            速率估，第一批还没回来之前没有数据，先显示"预估中" */}
                        <Space size={4}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            已用 {fmtClock(pp.elapsed_sec)} ·{" "}
                            {pp.estimated_remaining_sec != null ? `预计还需 ${fmtEta(pp.estimated_remaining_sec)}` : "预估中…"}
                          </Typography.Text>
                          {/* 一跑就是几十分钟，选错版本/挑错项目只能干等着实在难受。
                              已经发给 AI 的那一批撤不回来（中途停会留下写一半的草稿），
                              所以是"跑完这批就停"，几十秒内生效 */}
                          <Popconfirm
                            title="停止预标注？"
                            description="当前这一批跑完就停，已经写好的草稿保留；剩下没跑的任务下次再跑"
                            onConfirm={async () => {
                              await cancelProjectPrelabel(p.id);
                              message.success("正在停止，当前这一批跑完就停");
                            }}
                          >
                            <Button size="small" danger type="link" style={{ padding: 0 }}>
                              停止
                            </Button>
                          </Popconfirm>
                        </Space>
                      </div>
                    </Tooltip>
                  )}
                  {pp?.status === "done" && pp.total > 0 && (
                    // 上一次的总耗时一直留在这里（后端重启后从 audit_logs 取），不用点开弹窗找
                    <Typography.Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 2 }}>
                      上次 AI 预标注：{pp.succeeded} 个，总耗时 {fmtClock(pp.elapsed_sec)}
                      {pp.finished_at != null && `（${new Date(pp.finished_at * 1000).toLocaleString("zh-CN", { hour12: false })}）`}
                    </Typography.Text>
                  )}
                  {(() => {
                    const sp = seekProgress[p.id];
                    if (!sp || sp.status === "idle") return null;
                    // 暂停时这一整块照样要显示——不然按了暂停进度条就消失了，
                    // 看着像任务没了
                    if (sp.status === "running" || sp.status === "paused") {
                      const seekPaused = sp.status === "paused";
                      return (
                        <div style={{ marginBottom: 4 }} onClick={(e) => e.stopPropagation()}>
                          {/* 跑起来之后**最要紧的是能随时看见它在答什么**。
                              一批跑一两个小时，最后得 0 条候选才发现不对，那是白等；
                              而每一行日志里已经写着「判 none 4、看不清 3、…」，
                              早看一眼就知道该不该停下来改参数。鼠标放上去就出，
                              不用点开弹窗（弹窗一开，项目列表就看不见了） */}
                          <Tooltip
                            placement="bottomLeft"
                            overlayStyle={{ maxWidth: 720 }}
                            title={
                              sp.detail?.length ? (
                                <div style={{ fontSize: 12, lineHeight: 1.7, maxHeight: 320, overflow: "auto" }}>
                                  {sp.detail.slice(-14).map((d, i) => (
                                    <div key={`${i}-${d.slice(0, 12)}`}>{d}</div>
                                  ))}
                                </div>
                              ) : "刚开始，还没有日志"
                            }
                          >
                            <Progress
                              size="small"
                              status={seekPaused ? "normal" : "active"}
                              strokeColor={seekPaused ? "#bfbfbf" : "#eb2f96"}
                              percent={sp.total ? Math.round((sp.processed / sp.total) * 100) : 0}
                              format={() => `${sp.dry_run ? "预览" : "画面"} ${sp.processed}/${sp.total}${seekPaused ? " 已暂停" : ""}`}
                            />
                          </Tooltip>
                          <Space size={4}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {sp.dry_run ? `会送 ${sp.clips_candidate} 段` : `已送 ${sp.clips_sent} 段 · ${seekYield(sp)}${answerNote(sp)} · 约 $${sp.est_usd}`}
                              {" · "}已用 {fmtClock(sp.elapsed_sec)}
                            </Typography.Text>
                            {/* 这一步是花钱的（每段问一次大模型），能随时按住比建索引那边更要紧：
                                看到前几条结果不对就该停下来改问法，而不是把钱花完再说 */}
                            {seekPaused ? (
                              <Tooltip title="接着问没问的那些视频">
                                <Button size="small" type="link" style={{ padding: 0 }}
                                  onClick={async () => { await resumeVisionSeek(p.id); pollSeek([p.id]); }}>继续</Button>
                              </Tooltip>
                            ) : (
                              <Tooltip title="正在问的这个视频问完就停住，后面的不开始；点「继续」接着问。钱只花到停住那一刻">
                                <Button size="small" type="link" style={{ padding: 0 }}
                                  onClick={async () => { await pauseVisionSeek(p.id); pollSeek([p.id]); }}>暂停</Button>
                              </Tooltip>
                            )}
                            <Popconfirm
                              title="停止找片段？"
                              description="正在问的这个视频会跑完，之后的不再发；已写好的候选保留"
                              onConfirm={async () => {
                                await cancelVisionSeek(p.id);
                                message.success("正在停止");
                              }}
                            >
                              <Button size="small" danger type="link" style={{ padding: 0 }}>
                                停止
                              </Button>
                            </Popconfirm>
                          </Space>
                        </div>
                      );
                    }
                    if (sp.total > 0) {
                      return (
                        <Typography.Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 2 }}>
                          上次大模型看视频找动作{sp.dry_run ? "（预览）" : ""}：{sp.succeeded} 个任务，
                          {sp.dry_run ? `会送 ${sp.clips_candidate} 段` : `送 ${sp.clips_sent} 段，${seekYield(sp)}${answerNote(sp)}，约 $${sp.est_usd}`}
                          {sp.status === "cancelled" && "（已停止）"}
                          {sp.status === "error" && `（出错：${sp.error_message}）`}
                          {/* 攒着等人筛的：不摆个按钮在这儿，跑完就没人知道它们在哪 */}
                          {!!sp.found && (
                            <Button size="small" type="link" style={{ padding: "0 4px" }}
                              onClick={(e) => { e.stopPropagation(); openReview(p.id); }}>
                              筛一筛（{sp.found} 段待处理）
                            </Button>
                          )}
                        </Typography.Text>
                      );
                    }
                    return null;
                  })()}
                  {(() => {
                    const ip = indexProgress[p.id];
                    if (!ip || ip.status === "idle") return null;
                    if (ip.status === "running" || ip.status === "paused") {
                      const paused = ip.status === "paused";
                      return (
                        <div style={{ marginBottom: 4 }} onClick={(e) => e.stopPropagation()}>
                          <Progress size="small" status={paused ? "normal" : "active"} strokeColor={paused ? "#8c8c8c" : "#2f54eb"}
                            percent={ip.total ? Math.round((ip.processed / ip.total) * 100) : 0}
                            format={() => `索引 ${ip.processed}/${ip.total}${paused ? "（已暂停）" : ""}`} />
                          <Space size={4}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {ip.current ?? ""} · 已用 {fmtClock(ip.elapsed_sec)}
                            </Typography.Text>
                            {paused ? (
                              <Tooltip title="接着建没建的那些路">
                                <Button size="small" type="link" style={{ padding: 0 }}
                                  onClick={async () => { await resumeVisionIndex(p.id); pollIndex([p.id]); }}>继续</Button>
                              </Tooltip>
                            ) : (
                              <Tooltip title="正在建的那几路建完就停住，后面的不开始；点「继续」接着建">
                                <Button size="small" type="link" style={{ padding: 0 }}
                                  onClick={async () => { await pauseVisionIndex(p.id); pollIndex([p.id]); }}>暂停</Button>
                              </Tooltip>
                            )}
                            <Popconfirm title="停止建索引？" description="立刻停，正在建的那几路也掐掉；建好的保留，下次不用重建"
                              onConfirm={async () => { await cancelVisionIndex(p.id); message.success("已停止"); pollIndex([p.id]); }}>
                              <Button size="small" danger type="link" style={{ padding: 0 }}>停止</Button>
                            </Popconfirm>
                          </Space>
                        </div>
                      );
                    }
                    if (ip.total > 0) {
                      return (
                        <Typography.Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 2 }}>
                          上次画面索引（{ip.cam}）：新建 {ip.built}，已有 {ip.cached}，失败 {ip.failed}
                          {ip.status === "cancelled" && "（已停止）"}
                          {ip.status === "error" && `（出错：${ip.error_message}）`}
                        </Typography.Text>
                      );
                    }
                    return null;
                  })()}
                <Space size={4} wrap>
                  <span>共 {total}</span>
                  {(Object.keys(counts) as TaskStatus[]).map((s) => (
                    <Tag
                      key={s}
                      color={TASK_STATUS_META[s]?.color}
                      style={{ cursor: "pointer" }}
                      title={`只看${TASK_STATUS_META[s]?.label ?? s}的任务`}
                      onClick={(e) => {
                        // 点状态 Tag = 展开这个项目并只看这个状态；别触发行本身的展开/收起切换
                        e.stopPropagation();
                        setFilter(p.id, { status: s });
                        setExpandedKeys(() => [p.id]);
                      }}
                    >
                      {TASK_STATUS_META[s]?.label ?? s} {counts[s]}
                    </Tag>
                  ))}
                </Space>
                {!fillOnly && (() => {
                  // 🔖 备忘：全部通过了也可能还有几段留着以后处理（复合要拆、画面看不清…），不用展开就看得到
                  const mk = scratchReview?.marks?.[String(p.id)];
                  if (!mk || !mk.n) return null;
                  const KIND: Record<string, string> = { compound: "复合要拆", boundary: "边界拿不准", unclear: "看不清狗", av_mismatch: "画面≠IMU", other: "其它" };
                  const detail = Object.entries(mk.by_kind).map(([k, n]) => `${KIND[k] ?? k} ${n}`).join("、");
                  return (
                    <div style={{ marginTop: 4 }}>
                      <Tooltip title={`${mk.n} 段打了备忘：${detail}。点一下展开、只看有备忘的任务`}>
                        <Tag color="gold" style={{ cursor: "pointer" }}
                          onClick={(e) => { e.stopPropagation(); setFilter(p.id, { marked: true, status: "ALL" }); setExpandedKeys(() => [p.id]); }}>
                          🔖 备忘 {mk.n}{detail ? `（${detail}）` : ""}
                        </Tag>
                      </Tooltip>
                    </div>
                  );
                })()}
                {!fillOnly && (() => {
                  // 这一类待判的疑似片段：负例多半还停在「疑似」（确认了才变成片段），这是现在要去判的
                  const cn = scratchReview?.candidates?.[String(p.id)] ?? 0;
                  if (!cn) return null;
                  const short = focus?.name ?? "抓挠";
                  return (
                    <div style={{ marginTop: 4 }}>
                      <Tooltip title={`${short}还有 ${cn} 条疑似片段没判（没确认也没排除）。点一下展开、只看有疑似${short}待判的任务`}>
                        <Tag color="purple" style={{ cursor: "pointer" }} onClick={(e) => {
                          e.stopPropagation();
                          const names = new Set<string>();
                          for (const t of tasksOf(p.id)) {
                            for (const n of Object.keys(t.cand_labels ?? {})) {
                              if (focusLabels.some((f) => n === f || n.startsWith(`${f}-`) || currentName(n) === f)) names.add(n);
                            }
                          }
                          setFilter(p.id, { cand: true, candLabels: names.size ? [...names] : focusLabels, labels: [],
                                            unreviewedOnly: false, segReturned: false, status: "ALL" });
                          setExpandedKeys(() => [p.id]);
                        }}>
                          疑似{short} 待判 {cn}
                        </Tag>
                      </Tooltip>
                    </div>
                  );
                })()}
                {!fillOnly && (() => {
                  // 抽查：新模型报了、人工没标的片段，请人对着视频判（不管当前重点是什么都显示）
                  const sn = scratchReview?.spot?.[String(p.id)] ?? 0;
                  if (!sn) return null;
                  return (
                    <div style={{ marginTop: 4 }}>
                      <Tooltip title={`有 ${sn} 段「专项·${specialWhat(p.id)}」还没判（给模型调整用）：模型很有把握报了、人工却没标。点一下展开、只看这些任务；打开任务后疑似片段面板默认只显示这几段。判了就自动记下，不用认领、不用提交`}>
                        <Tag color="red" style={{ cursor: "pointer", fontWeight: 600 }} onClick={(e) => {
                          e.stopPropagation();
                          setFilter(p.id, { spot: true, cand: false, candLabels: [], labels: [],
                                            unreviewedOnly: false, segReturned: false, status: "ALL" });
                          setExpandedKeys(() => [p.id]);
                        }}>
                          专项·{specialWhat(p.id)} 待判 {sn}
                        </Tag>
                      </Tooltip>
                    </div>
                  );
                })()}
                {(() => {
                  // 补标：模型在没人标的时间里报的抓挠（抽查约 3/4 是漏标的），确认了写进标注
                  const fn = scratchReview?.fill?.[String(p.id)] ?? 0;
                  if (!fn) return null;
                  return (
                    <div style={{ marginTop: 4 }}>
                      <Tooltip title={`有 ${fn} 段「补标」疑似抓挠还没判：模型在没人标过的时间里很有把握报了抓挠，抽查下来约 3/4 是漏标的真抓挠。点一下展开、只看这些任务；是抓挠就确认（起止可以先调），会写进标注`}>
                        <Tag color="geekblue" style={{ cursor: "pointer", fontWeight: 600 }} onClick={(e) => {
                          e.stopPropagation();
                          setFilter(p.id, { fill: true, spot: false, cand: false, candLabels: [], labels: [],
                                            unreviewedOnly: false, segReturned: false, status: "ALL" });
                          setExpandedKeys(() => [p.id]);
                        }}>
                          补标·抓挠 待判 {fn}
                        </Tag>
                      </Tooltip>
                    </div>
                  );
                })()}
                {!fillOnly && (() => {
                  const sr = scratchReview?.projects[String(p.id)];
                  if (!sr || !sr.n) return null;
                  // 打了备忘的「先放着」，不算没通过（项目行上的 🔖 备忘单独列）
                  const notPassed = sr.n - sr.approved - (sr.marked ?? 0);
                  // 点一下：展开这个项目，只看抓挠还没审的任务
                  // 还有没审的就看没审的；全审过了、只剩退回的，就看退回待改的
                  const open = (e: React.MouseEvent, unreviewed: boolean) => {
                    e.stopPropagation();
                    const ids = labelsOf(p.id).filter(isFocusLabel).map((l) => l.id);
                    const u = unreviewed && sr.unreviewed > 0;
                    setFilter(p.id, { labels: ids, unreviewedOnly: u, segReturned: !u && sr.returned > 0, status: "ALL" });
                    setExpandedKeys(() => [p.id]);
                  };
                  return (
                    <div style={{ marginTop: 4 }}>
                      <Tooltip title={`${focus?.hint ?? focusName}（含细类）共 ${sr.n} 段：通过 ${sr.approved}、退回待改 ${sr.returned}、还没审 ${sr.unreviewed}${sr.marked ? `、备忘先放着 ${sr.marked}` : ""}。点一下展开、只看这几类还没审的任务`}>
                        {notPassed > 0 ? (
                          <Space size={4} wrap>
                            {sr.approved > 0 && (
                              <Tag color="green" style={{ cursor: "pointer" }}
                                onClick={(e) => { e.stopPropagation(); setFilter(p.id, { labels: labelsOf(p.id).filter(isFocusLabel).map((l) => l.id), unreviewedOnly: false, segReturned: false, status: "ALL" }); setExpandedKeys(() => [p.id]); }}>
                                已通过 {sr.approved}
                              </Tag>
                            )}
                            <Tag color="red" style={{ cursor: "pointer" }} onClick={(e) => open(e, true)}>
                              {focusName} 未通过 {notPassed}
                            </Tag>
                            {sr.unreviewed > 0 && (
                              <Tag color="orange" style={{ cursor: "pointer" }} onClick={(e) => open(e, true)}>未审 {sr.unreviewed}</Tag>
                            )}
                            {sr.returned > 0 && (
                              <Tag color="magenta" style={{ cursor: "pointer" }}
                                onClick={(e) => { e.stopPropagation(); setFilter(p.id, { labels: labelsOf(p.id).filter(isFocusLabel).map((l) => l.id), segReturned: true, unreviewedOnly: false, status: "ALL" }); setExpandedKeys(() => [p.id]); }}>
                                退回待改 {sr.returned}
                              </Tag>
                            )}
                          </Space>
                        ) : (
                          <Tag color="green" style={{ cursor: "pointer" }}
                            onClick={(e) => { e.stopPropagation(); setFilter(p.id, { labels: labelsOf(p.id).filter(isFocusLabel).map((l) => l.id), unreviewedOnly: false, segReturned: false, status: "ALL" }); setExpandedKeys(() => [p.id]); }}>
                            {focusName} {sr.n} 段全部通过
                          </Tag>
                        )}
                      </Tooltip>
                    </div>
                  );
                })()}
                </div>
              );
            },
          },
          {
            title: "指派给",
            width: 140,
            render: (_, p: Project) => {
              const { named, hasUnassigned, unassignedN } = assigneeSummary(p.id);
              if (!named.length && !hasUnassigned) return "-";
              return (
                <Space size={4} wrap>
                  {named.map((n) => (
                    <UserTag key={n.id} name={n.name} role={n.role} me={n.id === userId} />
                  ))}
                  {hasUnassigned && (
                    // 点一下展开项目、只看这几个
                    <Tooltip title="点一下只看未指派的任务">
                      <Tag
                        style={{ cursor: "pointer" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setFilter(p.id, { unassigned: true, status: "ALL" });
                          setExpandedKeys(() => [p.id]);
                        }}
                      >
                        未指派 {unassignedN}
                      </Tag>
                    </Tooltip>
                  )}
                </Space>
              );
            },
          },
          { title: "标签数", width: 80, render: (_, p: Project) => labelCount(p.id) },
          {
            title: "操作",
            width: 400,
            render: (_, p: Project) =>
              isAdmin && (
                // 整行点击展开后，操作按钮得挡住这个冒泡，不然点"编辑"之类的
                // 按钮会连带把行展开/收起，体验很怪
                <Space wrap onClick={(e) => e.stopPropagation()}>
                  <Button size="small" type="link" onClick={() => setCreateForProject(p)}>
                    新建任务
                  </Button>
                  <Popconfirm
                    title="已提交的任务整份加入数据池？"
                    description="这个项目里标注员已提交 / 已通过的任务，全部片段进池（待定的不进；已在池里的不重复）"
                    onConfirm={async () => {
                      const r = await poolAdd({ project_ids: [p.id], source: "submitted" });
                      message.success(`加入 ${r.added} 段`);
                      refresh();
                    }}
                  >
                    <Button size="small" type="link">加入数据池</Button>
                  </Popconfirm>
                  <Button size="small" type="link" onClick={() => openBulkImport(p)}>
                    批量导入
                  </Button>
                  {/* 不用等人工标完：两个版本互相比，A/B 互相就是参照物。
                      跳到训练页的「模型对比」，预填这个项目并切到两版互比 */}
                  <Tooltip title="同一批样本让两个版本各跑一遍，看两版答得一样不一样。不需要人工标注，没审过的项目也能比">
                    <Button
                      size="small"
                      type="link"
                      onClick={() => navigate(`/training?tab=cmp&ab=1&project=${p.id}`)}
                    >
                      两版对比
                    </Button>
                  </Tooltip>
                  <Button size="small" type="link" onClick={() => openAssign(p)}>
                    指派
                  </Button>
                  {renderBulkClaim(p)}
                  <Button
                    size="small"
                    type="link"
                    loading={prelabelProgress[p.id]?.status === "running"}
                    onClick={() => {
                      setPrelabelOverwrite(false);
                      setPrelabelTarget(p);
                    }}
                  >
                    AI预标注
                  </Button>
                  {/* 跑起来之后鼠标放到这个按钮上就出实时日志。一批跑一两个小时，
                      最后得 0 条候选才发现不对是白等——而日志里每一行都写着模型
                      在答什么（判 none / 看不清 / 没过置信度线），早看一眼就能决定
                      停不停。放在按钮上是因为**人跑起来之后还会来点它**，那一刻
                      正是他想知道"现在怎么样了" */}
                  <Tooltip
                    placement="bottomRight"
                    overlayStyle={{ maxWidth: 720 }}
                    title={(() => {
                      const sp = seekProgress[p.id];
                      if (!sp || !["running", "paused"].includes(sp.status)) {
                        return "视觉大模型通看整段视频，把像舔/啃/抓挠/蹭的几秒挑出来";
                      }
                      return (
                        <div style={{ fontSize: 12, lineHeight: 1.7, maxHeight: 320, overflow: "auto" }}>
                          <div style={{ marginBottom: 4 }}>
                            {sp.processed}/{sp.total} · 已送 {sp.clips_sent} 段 · {seekYield(sp)}
                            {answerNote(sp)}
                          </div>
                          {sp.detail?.length
                            ? sp.detail.slice(-14).map((d, i) => <div key={`${i}-${d.slice(0, 12)}`}>{d}</div>)
                            : <div>刚开始，还没有日志</div>}
                        </div>
                      );
                    })()}
                  >
                    <Button
                      size="small"
                      type="link"
                      loading={seekProgress[p.id]?.status === "running"}
                      onClick={() => openSeek(p)}
                    >
                      大模型看视频找动作
                    </Button>
                  </Tooltip>
                  <Button
                    size="small"
                    type="link"
                    loading={["running", "paused"].includes(indexProgress[p.id]?.status ?? "")}
                    onClick={() => {
                      setIndexTarget(p);
                      pollIndex([p.id]);
                    }}
                  >
                    建画面索引
                  </Button>
                  {/* 第一阶段的落点：「我想要一张狗咬尾巴的图」。不挑任务、不要样例帧，
                      一句话搜整个项目——原来这个功能藏在某个任务的工作台里，
                      而想找第一张的时候，人手上恰恰还没有任何一条样例 */}
                  <Tooltip title="一句英文搜整个项目已建索引的画面（免费、秒出）。找到第一张之后，就能拿它去「找相似」扩一批">
                    <Button size="small" type="link" onClick={() => setPhraseTarget(p)}>
                      一句话找画面
                    </Button>
                  </Tooltip>
                  {/* 试错留下的候选散在几百个任务里。没有这一处，想推倒重来
                      只能删掉整个项目重建——那会把人工标的片段一起带走 */}
                  <Popconfirm
                    title={`整个项目一键去重？`}
                    description={<div style={{ maxWidth: 360 }}>每个任务（当前这一轮）：同类别互相重叠的并成一条（留审核通过 / 人确认过的那条，起止取并集）；父子类别压在一起的删粗的。类别冲突（同一轨不同类）要人看画面，不动，只报个数</div>}
                    okText="去重"
                    onConfirm={async () => {
                      const r = await segDedupeProject(p.id);
                      message.success(`处理了 ${r.tasks_changed} / ${r.tasks} 个任务：并掉 ${r.merged} 段重复，删掉 ${r.removed_parent} 段被细类盖住的粗类${r.conflicts_left ? `；还剩 ${r.conflicts_left} 段类别冲突要人看` : ""}`, 8);
                      refresh();
                    }}
                  >
                    <Tooltip title="整个项目的重复片段一次清掉（同类重叠并一条、父子压着删粗的），不用一个个任务点开">
                      <Button size="small" type="link">一键去重</Button>
                    </Tooltip>
                  </Popconfirm>
                  {PRIVACY_MASK && role === "super_admin" && <PrivacyMaskPanel project={p} onChanged={refresh} />}
                  <Tooltip title="按来源清点 / 整批删掉候选（一句话找画面、用这一张去扩、负例挖掘模型）。不用为了清一轮试错去删项目">
                    <Button size="small" type="link" onClick={() => openPurge(p)}>
                      清理候选
                    </Button>
                  </Tooltip>
                  {/* 早期导进来的项目十几天混在一起，查某一天要翻半天。拆成跟新采数据
                      一样"一天一个项目"的形状。任务是搬走的不是复制的，标注一条不丢 */}
                  {(p.description ?? "").includes("已按日期拆成") ? (
                    <Popconfirm
                      title="撤销拆分？"
                      description={
                        <div style={{ maxWidth: 340 }}>
                          拆出来的那几个「YYYY-MM-DD」项目会整个删掉（里面是副本），这个项目回到拆分前的样子。
                          在拆出来的项目里改过的标注会丢。
                        </div>
                      }
                      okButtonProps={{ danger: true }}
                      onConfirm={async () => {
                        const r = await unsplitProject(p.id);
                        message.success(`已撤销：删掉 ${r.removed.length} 个拆出来的项目` +
                          (r.moved_back ? `，搬回 ${r.moved_back} 个任务` : ""), 8);
                        refresh();
                      }}
                    >
                      <Button size="small" type="link">
                        撤销拆分
                      </Button>
                    </Popconfirm>
                  ) : (
                    <Popconfirm
                      title="按采集日期拆成一天一个项目？"
                      description={
                        <div style={{ maxWidth: 340 }}>
                          这个项目的 <b>{tasksOf(p.id).length}</b> 个任务会按各自样本的采集日期
                          <b>复制</b>到新建的「YYYY-MM-DD」项目里（标注结果、轮次一起复制；标签整套克隆）。
                          <b>这个项目原样保留</b>，用来对照拆得对不对；核对完把它「停用」即可——
                          导出训练集时不指定项目会跳过停用的项目，同一段标注不会算两遍。
                        </div>
                      }
                      okText="拆"
                      onConfirm={async () => {
                        const r = await splitProjectByDate(p.id);
                        message.success(
                          `拆成 ${r.created.length} 个项目：${r.created.map((c) => `${c.name}（${c.n_tasks}）`).join("、")}` +
                            (r.skipped_no_date ? `；${r.skipped_no_date} 个没有采集日期的任务没拆` : ""),
                          10,
                        );
                        refresh();
                      }}
                    >
                      <Tooltip title="老项目十几天混在一起的话，拆成一天一个项目，跟新采的数据一个形状，方便查阅调整。原项目不动">
                        <Button size="small" type="link">
                          按日期拆分
                        </Button>
                      </Tooltip>
                    </Popconfirm>
                  )}
                  <Button size="small" type="link" onClick={() => openEdit(p)}>
                    编辑
                  </Button>
                  <Button
                    size="small"
                    type="link"
                    onClick={async () => {
                      await updateProject(p.id, { is_active: !p.is_active });
                      refresh();
                    }}
                  >
                    {p.is_active ? "停用" : "启用"}
                  </Button>
                  <Popconfirm
                    title="删除项目"
                    description={
                      <div style={{ maxWidth: 320 }}>
                        会连同该项目下的 <b>{tasksOf(p.id).length}</b> 个任务（含它们的标注结果和审核记录）
                        和 <b>{labelCount(p.id)}</b> 个标签一起删掉，不可恢复。
                        只是暂时不用的话建议改成「停用」。
                      </div>
                    }
                    okButtonProps={{ danger: true }}
                    onConfirm={() => handleDelete(p.id)}
                  >
                    <Button size="small" danger type="link">
                      删除
                    </Button>
                  </Popconfirm>
                </Space>
              ),
          },
        ])}
      />

      <Modal
        title={`建画面索引 - ${indexTarget?.name ?? ""}`}
        open={indexTarget != null}
        onCancel={() => setIndexTarget(null)}
        okText="开始建"
        confirmLoading={indexStarting}
        okButtonProps={{
          disabled:
            !indexTarget ||
            ["running", "paused"].includes(indexProgress[indexTarget.id]?.status ?? "") ||
            indexProgress[indexTarget.id]?.service?.available === false,
        }}
        onOk={async () => {
          if (!indexTarget) return;
          setIndexStarting(true);
          try {
            await startVisionIndex(indexTarget.id, { cam: indexCam, force: indexForce, mode: indexMode });
            message.info("已开始，进度在项目行里看");
            await pollIndex([indexTarget.id]);
            setIndexTarget(null);
          } finally {
            setIndexStarting(false);
          }
        }}
        destroyOnClose
      >
        {indexTarget && (
          <Space direction="vertical" style={{ width: "100%" }}>
            <Typography.Paragraph style={{ marginBottom: 0 }}>
              给项目里每路视频框出狗、算成向量存起来（本地跑 SigLIP，不花钱）。
              建好之后「找相似」「一句话找画面」才有东西可搜。索引建一次就够，加新标签不用重建。
            </Typography.Paragraph>
            {indexProgress[indexTarget.id]?.service?.available === false && (
              <Alert type="warning" showIcon message={`视觉服务那边向量模型不可用：${indexProgress[indexTarget.id]?.service?.error ?? ""}`} />
            )}
            {/* 档位：这是这一屏最要紧的选择，摆在最前面 */}
            <div>
              <Typography.Text strong style={{ marginRight: 8 }}>密度：</Typography.Text>
              <Radio.Group size="small" value={indexMode} onChange={(e) => setIndexMode(e.target.value)}>
                <Radio.Button value="fast">快档（只取关键帧）</Radio.Button>
                <Radio.Button value="fine">精档（每秒一帧）</Radio.Button>
              </Radio.Group>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 4, marginBottom: 0 }}>
                {indexMode === "fast" ? (
                  <>
                    只解关键帧，<b>全量 224 路几分钟</b>。但这批素材关键帧约 12 秒一个——
                    <b>短动作会整个漏掉</b>（5 秒的抓挠有一半以上概率一帧都没采到）。
                    适合「先把索引建起来、一句话找到第一张样例」和粗筛哪几路有戏。
                  </>
                ) : (
                  <>
                    每秒一帧，<b>一路十几秒、全量 224 路约 40 分钟</b>。找相似扩样本、写候选要用这一档。
                    建议：先用快档全量刷一遍找到目标，再**只对要扩的那几路**建精档。
                  </>
                )}
                <br />
                已经有精档的那几路，再建快档会直接跳过——<b>不会被降级</b>。
              </Typography.Paragraph>
            </div>
            <Space wrap>
              <span>
                哪一路：
                <Select size="small" value={indexCam} onChange={(v) => setIndexCam(v)} style={{ width: 200 }}
                  options={[
                    { value: "all", label: "全部（有几路建几路）" },
                    { value: "cam1", label: "视角1（cam1）" },
                    { value: "cam2", label: "视角2（cam2）" },
                    { value: "cam3", label: "视角3（cam3）" },
                  ]} />
              </span>
              <Checkbox checked={indexForce} onChange={(e) => setIndexForce(e.target.checked)}>
                已有索引的也重建
              </Checkbox>
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              视角1/2/3 是<b>每只狗样本里的槽位</b>（跟工作台里的视角1/2/3 一样），不是现场摄像头编号。
              「全部」的意思：狗场只建每只狗自己房间那一路（公共区几只狗同在，对不上是哪只的 IMU）；
              影棚三路都是公共的，全建。
            </Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              一小时视频一两分钟（狗检测每秒一帧）。已经建过的直接跳过。
              {indexProgress[indexTarget.id]?.service?.indexed_videos != null && ` 视觉服务上已有 ${indexProgress[indexTarget.id]?.service?.indexed_videos} 路索引。`}
            </Typography.Text>
            {(() => {
              const ip = indexProgress[indexTarget.id];
              if (!ip || ip.status === "idle" || !ip.detail.length) return null;
              return (
                <div style={{ maxHeight: 160, overflow: "auto", fontSize: 12, color: "#666", background: "var(--sl-fill)", padding: 8 }}>
                  {ip.detail.slice(-30).map((line, i) => (<div key={i}>{line}</div>))}
                </div>
              );
            })()}
          </Space>
        )}
      </Modal>
      <Modal
        title={`大模型看视频找动作 - ${seekTarget?.name ?? ""}`}
        open={seekTarget != null}
        onCancel={() => setSeekTarget(null)}
        onOk={handleStartSeek}
        okText={seekDryRun ? "试算（不花钱）" : seekReview ? "开始找（跑完再筛）" : "开始找"}
        confirmLoading={seekStarting}
        okButtonProps={{
          disabled:
            !seekTarget ||
            seekLabels.length === 0 ||
            seekEligible(seekTarget.id).length === 0 ||
            seekProgress[seekTarget.id]?.status === "running" ||
            (!seekDryRun && seekProgress[seekTarget.id]?.service?.available === false),
        }}
        destroyOnClose
      >
        {seekTarget && (
          <Space direction="vertical" style={{ width: "100%" }}>
            <Typography.Paragraph style={{ marginBottom: 0 }}>
              让视觉大模型<b>通看整段视频</b>，把像<b>舔 / 啃 / 抓挠 / 蹭</b>的几秒挑出来（还会说是身上哪一处、
              为什么这么判），跑完先筛一遍，勾中的写成「疑似片段」候选。不用人从 24 小时视频里翻。
              <br />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                跟「找相似」的分工：这边<b>不需要你先有样例</b>，某个动作一条都没标过时只有它能从零找出来，
                代价是按段问大模型、慢且花钱；一旦某个类别攒够几条，后面用「找相似」扩，免费又瞬间。
              </Typography.Text>
            </Typography.Paragraph>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              流程：本地先筛「画面里有狗且在动」的几秒窗（不花钱）→ 裁出狗那一块、抽几帧问大模型（走 API，按段计费）
              → 相邻同类合成一段。每个视频最多送 <b>{seekMaxClips}</b> 段，这是花费上限（本地模型不花钱，这个数只影响耗时）。
              <b>先「建画面索引」再来</b>：建过索引的视频这里不用再解码检测，预览秒出；没建的每路要一两分钟。
            </Typography.Text>
            {seekProgress[seekTarget.id]?.service?.available === false && (
              <Alert
                type="warning"
                showIcon
                message={`视觉服务那边找片段不可用：${seekProgress[seekTarget.id]?.service?.error ?? ""}（预览不需要它问模型，还能跑）`}
              />
            )}
            {seekableLabels(seekTarget.id).length === 0 ? (
              <Alert type="error" showIcon message="项目里没有 舔身体 / 啃身体 / 抓挠 / 蹭身体 这几个标签，先去标签管理套用「抓/舔/啃/蹭」模板" />
            ) : (
              <div>
                <Typography.Text style={{ marginRight: 8 }}>找哪些：</Typography.Text>
                <Select
                  mode="multiple"
                  size="small"
                  style={{ minWidth: 280 }}
                  value={seekLabels}
                  onChange={(v) => setSeekLabels(v)}
                  options={seekableLabels(seekTarget.id).map((n) => ({ value: n, label: n }))}
                />
                <Tooltip title="让模型顺便判断是身上哪一处。层级标签上线后「啃」底下有 37 条部位，全问一遍 prompt 会很长、模型在几十个选项里也挑不准（几帧俯拍分不出左右），选项越细越容易乱选。候选写进来是「抓挠-耳/耳后」这种，人在工作台里还能改细">
                  <span style={{ marginLeft: 12 }}>
                    部位问到：
                    <Select size="small" value={seekPartDepth} onChange={(v) => setSeekPartDepth(v)} style={{ width: 130 }}
                      options={[
                        { value: 0, label: "不问部位" },
                        { value: 1, label: "大区域" },
                        { value: 2, label: "具体部位" },
                        { value: 3, label: "连左右" },
                      ]} />
                  </span>
                </Tooltip>
              </div>
            )}
            <div>
              <Typography.Text style={{ marginRight: 8 }}>用哪个模型：</Typography.Text>
              <Select
                size="small"
                style={{ minWidth: 320 }}
                value={seekLlm}
                onChange={(v) => setSeekLlm(v)}
                options={[
                  { value: "", label: "视觉服务环境变量里的 Claude key（老方式）" },
                  ...(llmProviders ?? [])
                    .filter((p) => p.enabled && (p.has_key || p.key_optional))
                    .flatMap((p) =>
                      p.models.map((m) => ({
                        value: `${p.provider}|${m.name}`,
                        label: `${p.display_name} · ${m.name}${m.price_in ? `（$${m.price_in}/$${m.price_out} 每百万）` : ""}`,
                      }))
                    ),
                ]}
              />
              <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
                在「大模型 API」页配 key 和模型。换一个模型再跑同一批，两家的候选会并排放着，不互相覆盖
              </Typography.Text>
            </div>
            <Space wrap>
              <span>
                看哪一路：
                <Select size="small" value={seekCam} onChange={(v) => setSeekCam(v)} style={{ width: 320 }}
                  options={[
                    // 「全部」不是字面全部，是 usable_cams：按文件名里的 _imuM 和布局表，
                    // **只跑这只狗自己单间那一路**，狗场的 cam7 公共区自动排掉。
                    // 这就是"按 imu 对应 cam 来跑"，正常情况下人根本不用碰下面那几项——
                    // 它们是手动指定某个槽位的后路，而槽位编号不是机位号（见 camSlots），
                    // 选错了就会去公共区找，找到的狗对不上这条 IMU
                    { value: "all", label: "按 IMU 配对的那一路（推荐，默认）" },
                    ...(camSlots?.slots ?? [{ slot: "cam1" }, { slot: "cam2" }, { slot: "cam3" }] as never[])
                      .map((x: { slot: string; videos?: number; public?: number;
                                 cams?: { label: string; videos: number }[] }) => ({
                        value: x.slot,
                        disabled: x.videos === 0,
                        label: (
                          <span>
                            {x.slot}
                            {x.cams?.length ? (
                              <span style={{ color: "#999", fontSize: 12 }}>
                                {" · "}{x.cams.slice(0, 2).map((c) => c.label).join("、")}
                                {x.cams.length > 2 ? " 等" : ""}
                                {" · "}{x.videos} 路
                              </span>
                            ) : x.videos === 0 ? (
                              <span style={{ color: "#999", fontSize: 12 }}> · 这个项目里没有</span>
                            ) : null}
                          </span>
                        ),
                      })),
                  ]} />
              </span>
              {/* 选中的槽位里有多少路是公共区：那一路六只狗同框，找到的对不上这条 IMU。
                  这句不说，人只会看到一批"看着对、其实是别的狗"的候选 */}
              {(() => {
                const cur = camSlots?.slots?.find((x) => x.slot === seekCam);
                if (!cur || !cur.public) return null;
                return (
                  <Typography.Text type="warning" style={{ fontSize: 12 }}>
                    这一路里有 {cur.public} 路是公共区（几只狗同框），找到的狗不一定是这条 IMU 的
                  </Typography.Text>
                );
              })()}
              <span>
                只跑这几处：
                <Tooltip title="按场地和机位挑，不是按「第几个槽位」——槽位是导入时的装箱顺序，影棚和狗场恰好都被塞进第 1 个，选它等于两处一起跑。留空 = 不限">
                  <Select
                    size="small"
                    mode="multiple"
                    allowClear
                    maxTagCount={1}
                    placeholder="不限（全跑）"
                    style={{ width: 260 }}
                    value={seekScopes}
                    onChange={setSeekScopes}
                    options={(camSlots?.scopes ?? []).map((x) => ({
                      value: x.key,
                      label: (
                        <span>
                          {x.label}{" "}
                          <span style={{ color: "#999", fontSize: 12 }}>
                            {x.videos} 路{x.public ? `・公共区` : ""}
                          </span>
                        </span>
                      ),
                    }))}
                  />
                </Tooltip>
              </span>
              {seekCam === "all" && (
                <Tooltip title="按视频文件名里的 _imuM 和现场布局表配对（site_layout）。狗场一间一狗一摄像头，配得上；影棚 4 只狗共处、3 路全公共，配不上——那里的候选会带「多狗同场」标记，画面里哪只是这条 IMU 的只能人看">
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    按文件名里的 IMU 号配对，只跑这只狗自己单间那一路；狗场的公共区（cam7）自动排掉。
                    影棚 4 只狗共处、没有单间，那里的候选会标「多狗同场」
                  </Typography.Text>
                </Tooltip>
              )}
              {/* 每个槽位实际装了哪些场地·机位，**全列出来**。
                  下拉里那一行只放得下前两个，剩下的收进「等」里——而"等"里的
                  恰恰是人要核对的那部分（这个项目到底有没有狗场1 的素材）。
                  这一屏是布局表跟现场对不对得上的唯一照面，截断等于白做 */}
              {camSlots?.slots?.some((x) => (x.cams?.length ?? 0) > 2) && (
                <Tooltip title="按视频文件名和布局表数出来的。跟现场对不上就是布局表（site_layout）该改了">
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    每一路的明细：
                    {camSlots.slots
                      .filter((x) => x.videos > 0)
                      .map((x) => `${x.slot}=${x.cams.map((c) => `${c.label} ${c.videos}`).join("、")}`)
                      .join("；")}
                  </Typography.Text>
                </Tooltip>
              )}
              <span>
                每个视频最多送：
                <InputNumber size="small" min={1} max={2000} value={seekMaxClips} onChange={(v) => setSeekMaxClips(v ?? 120)} style={{ width: 90 }} /> 段
              </span>
              <span>
                只跑前：
                <InputNumber size="small" min={1} max={seekEligible(seekTarget.id).length || 1} value={seekLimit ?? undefined}
                  placeholder="全部" onChange={(v) => setSeekLimit(v ?? null)} style={{ width: 90 }} /> 个任务
              </span>
            </Space>
            {/* 「只数会送多少段」那个勾去掉了：它回答的是"这一批要花多少钱"，
                而本地模型不花钱；跑完又什么结果都没有，占一行还得让人读一遍才知道
                不该勾。接口上的 dry_run 留着（别的调用方和测试在用），界面不给入口 */}
            <Tooltip title="模型一次能出几千段，里面混着的错的要是直接写进候选，人得跨几十个任务一条条排除。先摆成一屏缩略图过一眼，勾中的才写，类别不对还能当场改">
              <Checkbox checked={seekReview}
                        onChange={(e) => setSeekReview(e.target.checked)}>
                <b>先筛一遍再写</b>：跑完不直接写候选，把找到的段摆成一屏让你勾（跟「找相似」那一屏一样）
              </Checkbox>
            </Tooltip>
            <Typography.Text>
              本次将处理 <b>{Math.min(seekLimit ?? Infinity, seekEligible(seekTarget.id).length)}</b> 个待认领/标注中的任务。
              一小时视频本地筛选一两分钟，问模型每段一两秒、几段并行。
            </Typography.Text>
            {(() => {
              const sp = seekProgress[seekTarget.id];
              if (!sp || sp.status === "idle") return null;
              return (
                <div style={{ background: "var(--sl-fill)", padding: 8, borderRadius: 4 }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    上一次/当前{sp.dry_run ? "（预览）" : ""}：
                    {sp.status === "running" ? "进行中" : sp.status === "done" ? "已完成" : sp.status === "cancelled" ? "已停止" : "出错"}，
                    {sp.processed}/{sp.total}，成功 {sp.succeeded}，跳过 {sp.skipped}，失败 {sp.failed}，
                    会送/已送 {sp.clips_candidate}/{sp.clips_sent} 段，候选 {sp.candidates} 条，约 ${sp.est_usd}，
                    {sp.status === "running" ? "已用" : "总耗时"} {fmtClock(sp.elapsed_sec)}
                    {sp.labels.length > 0 && `，找的是 ${sp.labels.join("、")}`}
                    {sp.llm && `，模型 ${sp.llm}`}
                  </Typography.Text>
                  {sp.error_message && <Alert style={{ marginTop: 6 }} type="error" showIcon message={sp.error_message} />}
                  {sp.detail.length > 0 && (
                    <div style={{ maxHeight: 160, overflow: "auto", marginTop: 6, fontSize: 12, color: "#666" }}>
                      {sp.detail.slice(-30).map((line, i) => (
                        <div key={i}>{line}</div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}
          </Space>
        )}
      </Modal>
      <Modal
        title={`批量 AI 预标注 - ${prelabelTarget?.name ?? ""}`}
        open={prelabelTarget != null}
        onCancel={() => setPrelabelTarget(null)}
        onOk={handleStartPrelabel}
        okText="开始"
        confirmLoading={prelabelStarting}
        okButtonProps={{ disabled: !prelabelTarget || prelabelEligible(prelabelTarget.id, prelabelOverwrite, prelabelKeepHuman, prelabelNegOnly, prelabelSupplementOnly) === 0 }}
        // 里面有版本选择 + 一张历史记录表，默认 520 宽两边都挤
        width={880}
        destroyOnClose
      >
        {prelabelTarget && (
          <Space direction="vertical" style={{ width: "100%" }}>
            <Typography.Paragraph style={{ marginBottom: 0 }}>
              会对这个项目里 <b>待认领 / 标注中</b> 且还没有人动过的任务逐个调用 AI 模型，把预测出来的行为片段
              直接写进任务草稿。标注员打开任务时就已经有 AI 框了，只需要确认或纠正。
              已提交、已通过、被驳回的任务不会被碰；已经有人工标注的任务看下面那个勾。
            </Typography.Paragraph>
            {/* 三个按钮挤在一行文字旁边会被压得换行；Segmented 是一整条，
                自己占一行，说明另起一行 */}
            <div>
              <Typography.Text style={{ marginRight: 8 }}>版本：</Typography.Text>
              {/* 原来是 Segmented。加上端侧那两个之后有 5 个选项，Segmented 会很宽，
                  而且它**不支持分组**——线上和端侧混在一排看不出区别。换成 Select。 */}
              <Select
                size="small"
                {...INFER_SELECT_PROPS}
                value={prelabelMode}
                onChange={(v) => {
                  setPrelabelMode(v as InferMode);
                  saveText(PRELABEL_MODE_KEY, String(v));
                }}
                options={inferOptions}
              />
              <InferModeHelp />
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {hintOf(prelabelMode)}
            </Typography.Text>
            <Checkbox
              checked={prelabelOverwrite}
              disabled={prelabelNegOnly}
              onChange={(e) => {
                setPrelabelOverwrite(e.target.checked);
                saveBool(PRELABEL_OVERWRITE_KEY, e.target.checked);
              }}
            >
              连已经有 AI 片段的任务也重跑，用新结果<b>覆盖</b>旧的
            </Checkbox>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              不勾：已经有 AI 片段的任务直接跳过（只跑还没跑过的），换模型想刷新就得勾上。
              两种情况下<b>有人改过/确认过/标了待定的片段都不会被覆盖</b>——那是复看的成果。
            </Typography.Text>
            <Checkbox
              checked={prelabelKeepHuman}
              disabled={prelabelNegOnly}
              onChange={(e) => {
                setPrelabelKeepHuman(e.target.checked);
                saveBool(PRELABEL_KEEP_HUMAN_KEY, e.target.checked);
              }}
            >
              已有人工标注的任务（标注员做了一半的）：<b>片段一条不动，只补新的疑似片段</b>
            </Checkbox>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              算法新加了候选类别（进食 / 饮水 / 吠叫…）时用这个。标注员确认过的、改过的、自己画的片段，
              以及他已经判过的疑似片段都原样保留；跟这些重叠的同类候选不会再冒出来；大模型看视频 / 找相似给的候选也不动。
              不勾：这类任务整个跳过。已提交 / 已通过 / 被驳回的任务两种情况都不碰。
            </Typography.Text>
            <Checkbox
              checked={prelabelSupplementOnly}
              onChange={(e) => {
                setPrelabelSupplementOnly(e.target.checked);
                if (e.target.checked) setPrelabelNegOnly(false);
              }}
            >
              <b style={{ color: "#69b1ff" }}>补充漏检模式</b>（保留旧模型 AI 和人工审核片段，只补新模型多检出的不重叠行为）
            </Checkbox>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              适合换模型补漏（例如用 #61 补充 #83 漏检的影棚抓挠）：已有旧模型 AI 片段、人工改过/审核过的片段以及已有疑似片段<b>全部原样保留</b>；
              新模型预测到与已有片段重叠的直接跳过不重复加入，只把漏检的新片段切开背景补进去（还没跑过 AI 的空任务会正常完整预标注）。
            </Typography.Text>
            <Checkbox
              checked={prelabelNegOnly}
              onChange={(e) => {
                setPrelabelNegOnly(e.target.checked);
                saveBool(PRELABEL_NEG_ONLY_KEY, e.target.checked);
              }}
            >
              <b>只补负例片段</b>（进食 / 饮水 / 嗅闻…容易被判成抓挠的动作），别的一条不动
            </Checkbox>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              配「负例挖掘模型」用（训练记录里单独训了这些类别的那种，版本里选它）。勾上之后待认领 / 标注中的任务全部处理，
              模型判成这些类别的片段<b>直接写成 AI 片段（待确认）</b>，草稿里对应的「活动」剪掉；别的片段、疑似抓挠、
              疑似舔 / 甩头 / 吠叫 / 如厕、大模型看视频的候选、判过的候选都原样保留，上面两个勾也不起作用。
              选的模型没单独训这些类别的话，什么都不会写。
            </Typography.Text>
            {prelabelNegOnly && (() => {
              // 选的版本是不是负例挖掘模型：下拉里那种模型名字带「负例挖掘」（useInferModes）
              type Opt = { value?: unknown; label?: unknown; options?: Opt[] };
              const all = (inferOptions as Opt[]).flatMap((g) => g.options ?? [g]);
              const label = String(all.find((o) => o.value === prelabelMode)?.label ?? "");
              return label.includes("负例挖掘") ? null : (
                <Alert
                  type="warning"
                  showIcon
                  message="选的版本不是负例挖掘模型，跑了也不会写任何负例片段"
                  description="版本里选名字带「负例挖掘」的那个。没看到的话，先去「模型训练」的训练记录里把它启用（标着「负例挖掘：进食 / 饮水 / 嗅闻」的那条）。"
                />
              );
            })()}
            <Typography.Text>
              本次将处理{prelabelKeepHuman && !prelabelSupplementOnly ? "最多" : ""} <b>{prelabelEligible(prelabelTarget.id, prelabelOverwrite, prelabelKeepHuman, prelabelNegOnly, prelabelSupplementOnly)}</b> 个任务。AI 服务按文件多进程并行跑，
              整个过程在后台进行，项目行里能看到进度和预计剩余时间。
            </Typography.Text>
            {(() => {
              const pp = prelabelProgress[prelabelTarget.id];
              if (!pp || pp.status === "idle") return null;
              return (
                <div style={{ background: "var(--sl-fill)", padding: 8, borderRadius: 4 }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    上一次/当前：
                    {pp.status === "running"
                      ? "进行中"
                      : pp.status === "done"
                        ? "已完成"
                        : pp.status === "cancelled"
                          ? "已停止（剩下的没跑）"
                          : "出错"}
                    ，
                    {pp.processed}/{pp.total}，成功 {pp.succeeded}，跳过 {pp.skipped}，失败 {pp.failed}，
                    {pp.status === "running" ? "已用" : "总耗时"} {fmtClock(pp.elapsed_sec)}（其中等 AI {fmtClock(pp.ai_wait_sec)}）
                    {pp.status === "running" && (
                      <>，{pp.estimated_remaining_sec != null ? `预计还需 ${fmtEta(pp.estimated_remaining_sec)}` : "剩余时间预估中…"}</>
                    )}
                  </Typography.Text>
                  {pp.unmatched_labels.length > 0 && (
                    <Alert
                      style={{ marginTop: 6 }}
                      type="warning"
                      showIcon
                      message={`AI 类别「${pp.unmatched_labels.join("、")}」在项目标签里没有同名标签，这些片段被丢弃了；去「标签管理」补上后重新跑`}
                    />
                  )}
                  {pp.detail.length > 0 && (
                    <div style={{ maxHeight: 160, overflow: "auto", marginTop: 6, fontSize: 12, color: "#666" }}>
                      {pp.detail.slice(-30).map((line, i) => (
                        <div key={i}>{line}</div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}
            {prelabelHistory.length > 0 && (
              <div>
                <Typography.Text strong style={{ fontSize: 12 }}>
                  历史运行记录（每次跑完记一条，觉得慢了拿这些数字反馈）
                </Typography.Text>
                <Table
                  size="small"
                  rowKey="id"
                  pagination={false}
                  dataSource={prelabelHistory}
                  style={{ marginTop: 4 }}
                  columns={[
                    {
                      title: "时间",
                      width: 130,
                      render: (_, r: PrelabelRun) => (r.finished_at ? new Date(r.finished_at).toLocaleString("zh-CN", { hour12: false }) : "-"),
                    },
                    {
                      title: "数量",
                      width: 120,
                      render: (_, r: PrelabelRun) => (
                        <span>
                          {r.succeeded}
                          <span style={{ color: "#999" }}>
                            {" "}
                            / 跳过 {r.skipped} / 失败 {r.failed}
                          </span>
                        </span>
                      ),
                    },
                    {
                      title: "版本 / 模型",
                      width: 190,
                      // 换了模型重跑之后，两行数字差很多得说得清是模型变了还是数据变了
                      render: (_, r: PrelabelRun) =>
                        r.mode || r.model_path ? (
                          <Space size={4}>
                            {r.mode && <Tag>{withArchPrefix(archTagOfModelPath(r.model_path), modeLabelOf(r.mode))}</Tag>}
                            {r.model_path && (
                              <Tooltip title={r.model_path}>
                                <span style={{ color: "#999", fontSize: 12 }}>
                                  {r.model_path.split("/").slice(-1)[0]}
                                </span>
                              </Tooltip>
                            )}
                          </Space>
                        ) : (
                          <span style={{ color: "#999" }}>—</span>
                        ),
                    },
                    { title: "总耗时", width: 80, render: (_, r: PrelabelRun) => fmtClock(r.elapsed_sec) },
                    { title: "等 AI", width: 80, render: (_, r: PrelabelRun) => fmtClock(r.ai_wait_sec) },
                    {
                      title: "平均/个",
                      width: 80,
                      render: (_, r: PrelabelRun) => (r.avg_sec_per_task != null ? `${r.avg_sec_per_task}s` : "-"),
                    },
                    {
                      title: "结果",
                      render: (_, r: PrelabelRun) =>
                        r.status === "done" ? <Tag color="green">完成</Tag> : <Tag color="red">{r.error_message || "出错"}</Tag>,
                    },
                  ]}
                />
              </div>
            )}
          </Space>
        )}
      </Modal>

      <Modal
        title={editing ? `编辑项目 - ${editing.name}` : "新建项目"}
        open={open}
        onCancel={() => setOpen(false)}
        footer={null}
        // 新建：左边挑样本、右边填参数，一屏放下不用上下滚
        width={editing ? 520 : "min(1160px, 96vw)"}
        style={editing ? undefined : { top: 20 }}
        destroyOnClose
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <div style={editing ? undefined : { display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 24, alignItems: "start" }}>
          <div>
          {!editing && (
            <Form.Item
              label={
                <Space>
                  <span>要标的样本</span>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    已选 {createSelected.size} 个；不选也能建空项目，之后再「批量导入」
                  </Typography.Text>
                </Space>
              }
            >
              <div style={{ maxHeight: "calc(100vh - 300px)", minHeight: 240, overflow: "auto" }}>
                {renderSamplePicker(createSelected, updateCreateSelected, new Set())}
              </div>
            </Form.Item>
          )}
          </div>
          <div>
          {/* 「每天各建一个」放在项目名正上方：以前在左下角，勾完样本直接去右边填参数，常忘了勾。
              只有跨 ≥2 天才显示，勾了多天默认就是勾上的 */}
          {!editing && createDateCount >= 2 && (
            <Form.Item style={{ marginBottom: 8 }}>
              <Checkbox
                checked={perDate}
                onChange={(e) => {
                  setPerDateChoice(e.target.checked);
                  applyPerDate(e.target.checked);
                }}
              >
                <b>每天各建一个项目</b>（选了 {createDateCount} 天）
              </Checkbox>
              <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary, #999)", marginTop: 2 }}>
                {perDate
                  ? `会建 ${createDateCount} 个项目，名字分别是各自的日期；标注模式、模型、指派、标签模板每个项目都一样`
                  : `不勾就把这 ${createDateCount} 天的样本建成一个项目`}
              </div>
            </Form.Item>
          )}
          <Form.Item
            name="name"
            label="项目名"
            rules={[{ required: true }]}
            extra={
              editing
                ? undefined
                : perDate
                  ? undefined
                  : nameAuto
                    ? "默认用选中样本的日期；这天已经有项目了就自动加上模型名（同一份数据比不同模型），可以改"
                    : undefined
            }
          >
            <Input
              disabled={!editing && perDate}
              placeholder={editing ? undefined : "先勾样本会自动填成日期，或自己起名"}
              onChange={() => setNameAuto(false)}
            />
          </Form.Item>
          {!editing && (
            <Form.Item label="标注模式 / 指派">
              <Space wrap>
                <Select
                  style={{ width: 300 }}
                  value={createTaskType}
                  onChange={(v) => { setCreateTaskType(v); if (nameAuto && !perDate) form.setFieldsValue({ name: autoName(createSelected, createInferMode, v) }); }}
                  options={[
                    { value: "ai_assisted", label: "AI预标注+人工修改（建好后自动跑 AI）" },
                    { value: "from_scratch", label: "从零标注" },
                  ]}
                />
                <Select
                  style={{ width: 200 }}
                  allowClear
                  placeholder="指派给（留空进公共池）"
                  value={createAssignee ?? undefined}
                  onChange={(v) => setCreateAssignee(v ?? null)}
                  options={users
                    ?.filter((u) => u.is_active)
                    .map((u) => ({ value: u.id, label: u.display_name || u.username }))}
                  showSearch
                  optionFilterProp="label"
                />
              </Space>
            </Form.Item>
          )}
          {!editing && createTaskType === "ai_assisted" && (
            <Form.Item
              label="预标注模型"
              extra={
                effectiveAuxModes.length
                  ? `建好后按顺序跑：主模型 → ${effectiveAuxModes.map((_, i) => `辅补漏${i + 1}`).join(" → ")}。辅模型只补主模型漏掉的行为，不改主模型的片段`
                  : "只跑主模型。要补漏就在下面加辅模型，按顺序在主模型之后跑"
              }
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <Space size={6} style={{ width: "100%" }}>
                  <Tag color="blue" style={{ marginRight: 0 }}>主模型</Tag>
                  <Select
                    {...INFER_SELECT_PROPS}
                    style={{ width: 420, maxWidth: "100%" }}
                    value={createInferMode}
                    onChange={(v) => { setCreateInferMode(v); saveText(CREATE_MODE_KEY + "-v3", v); if (nameAuto && !perDate) form.setFieldsValue({ name: autoName(createSelected, v) }); }}
                    options={inferOptions}
                    title={hintOf(createInferMode)}
                  />
                  <InferModeHelp />
                </Space>
                <Space size={6} style={{ width: "100%" }} align="start">
                  <Tag color="purple" style={{ marginRight: 0 }}>辅补漏</Tag>
                  <Select
                    {...INFER_SELECT_PROPS}
                    mode="multiple"
                    allowClear
                    style={{ width: 420, maxWidth: "100%" }}
                    placeholder="可选，可多选；按选的先后顺序跑"
                    value={createAuxModes}
                    onChange={(v: string[]) => { setCreateAuxModes(v); saveText(CREATE_AUX_KEY, JSON.stringify(v)); }}
                    options={inferOptions}
                    optionFilterProp="label"
                  />
                </Space>
                {createAuxModes.includes(createInferMode) && (
                  <Typography.Text type="warning" style={{ fontSize: 12 }}>
                    辅模型里有一个跟主模型一样，会跳过它
                  </Typography.Text>
                )}
              </div>
            </Form.Item>
          )}
          <Form.Item name="description" label="说明">
            <Input.TextArea rows={2} placeholder="这个项目要标什么、给谁用" />
          </Form.Item>
          <Form.Item
            name="templateId"
            label="标签模板（可选）"
            extra={
              editing ? (
                <>
                  {/* 先说清楚现在是什么，再说这个框会干什么。**这个框是「套用」，
                      不是「当前值」**——它永远空着，而人打开编辑框第一个想知道的
                      恰恰是"现在用的哪个" */}
                  <div>
                    现在：
                    {curTpl == null
                      ? "读取中…"
                      : curTpl.templates.length === 0
                        ? `没有跟着任何模板（${curTpl.total} 个标签都是手动加的，或者改过颜色断开了跟随）`
                        : curTpl.templates.map((t) => `${t.name}（${t.labels} 个标签跟着它）`).join("、")}
                    {curTpl != null && curTpl.templates.length > 0 && curTpl.unlinked > 0 && (
                      <>
                        ；另有 {curTpl.unlinked} 个不跟模板
                        <Tooltip title="手动加的，或者套进来之后自己改过颜色——改颜色会断开跟随，之后模板改颜色不再同步过来">
                          <span style={{ borderBottom: "1px dashed #bbb", marginLeft: 2 }}>为什么</span>
                        </Tooltip>
                      </>
                    )}
                  </div>
                  <div>套用会把模板里的标签添加进来，已有同 code 的会跳过，不会覆盖</div>
                </>
              ) : (
                "创建后立即套用该模板的标签，不用另外去标签管理页配一遍"
              )
            }
          >
            <Select
              allowClear
              placeholder="不选则不套用，之后可以去「标签管理」页再套"
              options={templates?.map((t) => ({
                value: t.id,
                label: `${t.name}（${t.items.length} 个标签）`,
              }))}
              showSearch
              optionFilterProp="label"
            />
          </Form.Item>
          {editing && (
            <Form.Item label="启用">
              <Switch
                checked={editing.is_active}
                onChange={async (v) => {
                  await updateProject(editing.id, { is_active: v });
                  setEditing({ ...editing, is_active: v });
                  refresh();
                }}
              />
            </Form.Item>
          )}
          {editing && (
            <Form.Item
              label="输出模型负例片段"
              tooltip="模型判成负例类别（进食 / 饮水 / 嗅闻 / 啃…）的片段当成正式 AI 片段列出来（草稿里待确认），web 上补这些类别的标注方便。端侧只报抓挠这些，不需要，关掉"
            >
              <Switch
                checked={editing.model_neg !== false}
                onChange={async (v) => {
                  await updateProject(editing.id, { model_neg: v });
                  setEditing({ ...editing, model_neg: v });
                  refresh();
                }}
              />
            </Form.Item>
          )}
          <Button type="primary" htmlType="submit" block loading={creating}>
            {batchProgress
              ? batchProgress
              : editing
                ? "保存"
                : createSelected.size > 0
                  ? `创建项目并导入 ${createSelected.size} 个任务${createTaskType === "ai_assisted" ? "（自动 AI 预标注）" : ""}`
                  : "创建空项目"}
          </Button>
          </div>
          </div>
        </Form>
      </Modal>

      <Modal
        title="每日自动建项目 + AI 预标注（等 NAS 传完才跑）"
        open={autoDailyOpen}
        onCancel={() => setAutoDailyOpen(false)}
        footer={null}
        width={900}
        destroyOnClose
      >
        {!autoDaily ? (
          <Spin />
        ) : (() => {
          const cfg = autoDaily.config;
          const stageMeta: Record<string, { color: string; text: string }> = {
            ready: { color: "success", text: "已传完" },
            recording: { color: "processing", text: "录制中" },
            transferring: { color: "warning", text: "传输中" },
            settling: { color: "warning", text: "等静默" },
            unsynced: { color: "error", text: "未传完" },
            collector_offline: { color: "error", text: "采集机离线" },
          };
          const dayRow = (d: AutoDailyDayInfo, pickable: boolean) => {
            const sm = stageMeta[d.stage] ?? { color: "default", text: d.stage };
            const busy = autoDailyRunning.split(",").includes(d.date);
            return (
              <div key={d.date} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 10px", borderRadius: 6, background: "var(--sl-subtle-bg)", border: "1px solid var(--sl-subtle-border)", fontSize: 12 }}>
                <Space size={6} wrap style={{ minWidth: 0 }}>
                  {pickable && (
                    <Checkbox
                      checked={autoPickDates.includes(d.date)}
                      disabled={!!d.existing_project_id && d.missing_in_project === 0}
                      onChange={(e) => setAutoPickDates((p) => (e.target.checked ? [...p, d.date] : p.filter((x) => x !== d.date)))}
                    />
                  )}
                  <b>{d.date}</b>
                  <Tag color={sm.color} style={{ margin: 0 }}>{sm.text}</Tag>
                  {d.existing_project_id ? (
                    <Tag color="blue" style={{ margin: 0 }}>
                      已建 #{d.existing_project_id}（{d.existing_project_tasks} 任务{d.missing_in_project > 0 ? ` · 差 ${d.missing_in_project}` : ""}）
                    </Tag>
                  ) : (
                    <Tag style={{ margin: 0 }}>未建项目</Tag>
                  )}
                  {d.prelabel_status === "running" && <Tag color="processing" style={{ margin: 0 }}>AI 预标中</Tag>}
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    NAS {d.nas_csv_files} CSV · 库 {d.db_samples_count} 样本 · {d.reason}
                  </Typography.Text>
                </Space>
                {pickable && (
                  <Space size={4} style={{ flex: "none" }}>
                    <Button
                      size="small"
                      type={d.ready ? "primary" : "default"}
                      disabled={!d.ready || (!!d.existing_project_id && d.missing_in_project === 0) || !!autoDailyRunning}
                      loading={busy}
                      onClick={() => void doRunAutoDaily([d.date])}
                    >
                      {d.existing_project_id ? "补入并跑 AI" : "建项并跑 AI"}
                    </Button>
                    {!d.ready && d.stage !== "recording" && !d.existing_project_id && (
                      <Popconfirm
                        title={`${d.date} 的 NAS 还没确认传完，确定强制建项？`}
                        description="没传完的文件后面传完会自动补入项目并补跑 AI（开了「补传自动补入」时）"
                        onConfirm={() => void doRunAutoDaily([d.date], true)}
                      >
                        <Button size="small" danger type="link" disabled={!!autoDailyRunning}>强制</Button>
                      </Popconfirm>
                    )}
                  </Space>
                )}
              </div>
            );
          };
          const pickableDays = autoDaily.recent_days;
          return (
            <Space direction="vertical" size={12} style={{ width: "100%" }}>
              <Alert
                type={cfg.enabled ? "success" : "warning"}
                showIcon
                message={
                  <Space wrap>
                    <Switch checked={cfg.enabled} onChange={(v) => void patchAutoDaily({ enabled: v })} />
                    <b>{cfg.enabled ? "自动建项已开启" : "自动建项已关闭"}</b>
                    <span style={{ fontSize: 12 }}>
                      每天 {String(cfg.earliest_hour).padStart(2, "0")}:{String(cfg.earliest_minute).padStart(2, "0")} 起每 5 分钟检查；前一天的数据
                      <b>全部采集机字节校验通过 + 无传输中任务 + 目录静默 {cfg.quiet_minutes} 分钟</b> 后才自动建项目并跑 AI
                    </span>
                  </Space>
                }
                description={cfg.last_message ? <span style={{ fontSize: 12 }}>最近（{cfg.last_check_at}）：{cfg.last_message}</span> : undefined}
              />
              <div style={{ display: "grid", gridTemplateColumns: "110px 1fr", gap: "8px 12px", alignItems: "center", fontSize: 13 }}>
                <span>主模型</span>
                <Select
                  {...INFER_SELECT_PROPS}
                  style={{ width: "100%" }}
                  value={cfg.primary_mode}
                  options={inferOptions}
                  onChange={(v) => void patchAutoDaily({ primary_mode: String(v) })}
                />
                <span>辅补漏</span>
                <Select
                  {...INFER_SELECT_PROPS}
                  mode="multiple"
                  style={{ width: "100%" }}
                  value={cfg.aux_modes}
                  options={inferOptions}
                  optionFilterProp="label"
                  onChange={(v: string[]) => void patchAutoDaily({ aux_modes: v })}
                />
                <span>标签模板</span>
                <Select
                  allowClear
                  style={{ width: "100%" }}
                  value={cfg.template_id ?? undefined}
                  options={templates?.map((t) => ({ value: t.id, label: `${t.name}（${t.items.length} 个标签）` }))}
                  onChange={(v) => void patchAutoDaily(v == null ? { clear_template: true } : { template_id: Number(v) })}
                />
                <span>指派给</span>
                <Select
                  allowClear
                  placeholder="留空进公共池"
                  style={{ width: "100%" }}
                  value={cfg.assigned_to ?? undefined}
                  options={users?.filter((u) => u.is_active).map((u) => ({ value: u.id, label: u.display_name || u.username }))}
                  onChange={(v) => void patchAutoDaily(v == null ? { clear_assigned_to: true } : { assigned_to: Number(v) })}
                />
                <span>其他</span>
                <Space wrap size={12}>
                  <span>
                    最早{" "}
                    <InputNumber size="small" min={0} max={23} value={cfg.earliest_hour} style={{ width: 60 }}
                      onChange={(v) => v != null && void patchAutoDaily({ earliest_hour: Number(v) })} /> 点起检查
                  </span>
                  <span>
                    静默{" "}
                    <InputNumber size="small" min={0} max={60} value={cfg.quiet_minutes} style={{ width: 60 }}
                      onChange={(v) => v != null && void patchAutoDaily({ quiet_minutes: Number(v) })} /> 分钟
                  </span>
                  <Checkbox checked={cfg.require_all_sites} onChange={(e) => void patchAutoDaily({ require_all_sites: e.target.checked })}>
                    必须博朗旺1/2 + 影棚都传完
                  </Checkbox>
                  <Checkbox checked={cfg.auto_supplement} onChange={(e) => void patchAutoDaily({ auto_supplement: e.target.checked })}>
                    后续补传自动补入并补跑 AI
                  </Checkbox>
                  <span>
                    自动起始日{" "}
                    <DatePicker size="small" allowClear={false} value={cfg.auto_from_date ? dayjs(cfg.auto_from_date) : null}
                      onChange={(v) => v && void patchAutoDaily({ auto_from_date: v.format("YYYY-MM-DD") })} />
                  </span>
                </Space>
              </div>
              <div>
                <Typography.Text strong>今天 / 昨天</Typography.Text>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
                  {dayRow(autoDaily.today, false)}
                </div>
              </div>
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <Typography.Text strong>最近日期（可勾选批量建项）</Typography.Text>
                  <Space size={6}>
                    <Button size="small" onClick={() => setAutoPickDates(pickableDays.filter((d) => d.ready && !d.existing_project_id).map((d) => d.date))}>
                      勾选全部已传完未建的
                    </Button>
                    <Button size="small" type="primary" disabled={!autoPickDates.length || !!autoDailyRunning}
                      loading={!!autoDailyRunning && autoDailyRunning !== "auto" && autoPickDates.length > 1}
                      onClick={() => void doRunAutoDaily(autoPickDates)}>
                      建项并跑 AI（{autoPickDates.length} 天）
                    </Button>
                    <Button size="small" icon={<span>↻</span>} loading={autoDailyLoading} onClick={() => void loadAutoDaily()} />
                  </Space>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6, maxHeight: 360, overflowY: "auto" }}>
                  {pickableDays.map((d) => dayRow(d, true))}
                </div>
              </div>
              {cfg.history?.length > 0 && (
                <div>
                  <Typography.Text strong style={{ fontSize: 12 }}>自动建项记录</Typography.Text>
                  <div style={{ fontSize: 12, color: "var(--sl-text2)", marginTop: 4, maxHeight: 120, overflowY: "auto" }}>
                    {cfg.history.slice(0, 10).map((h, i) => (
                      <div key={i}>
                        {h.at} · {h.date} · {h.action === "created" ? "新建" : "补入"} #{h.project_id}（{h.tasks} 任务）· {h.trigger === "schedule" ? "自动" : "手动"}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </Space>
          );
        })()}
      </Modal>

      <Modal
        title={`指派项目 - ${assignTarget?.name ?? ""}`}
        open={assignTarget != null}
        onCancel={() => setAssignTarget(null)}
        onOk={handleAssign}
        okText="指派"
        confirmLoading={assigning}
        destroyOnClose
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          把这个项目下的任务一次性分给一个人，不用一个一个点。默认只改还没被认领的任务，
          已经有人在标或已提交的不动，免得把别人做了一半的活儿抢走。
        </Typography.Paragraph>
        <Space direction="vertical" style={{ width: "100%" }}>
          <Select
            style={{ width: "100%" }}
            placeholder="选择标注员（留空 = 收回指派，回到公共池）"
            allowClear
            value={assignUserId ?? undefined}
            onChange={(v) => setAssignUserId(v ?? null)}
            options={users
              ?.filter((u) => u.is_active)
              .map((u) => ({
                value: u.id,
                label: `${u.display_name || u.username}（${ROLE_META[u.role]?.label ?? u.role}）`,
              }))}
            showSearch
            optionFilterProp="label"
          />
          <Checkbox checked={includeClaimed} onChange={(e) => setIncludeClaimed(e.target.checked)}>
            连已被认领/已提交的任务一起改派（会退回待认领状态，已通过的不受影响）
          </Checkbox>
          {assignTarget && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              该项目共 {tasksOf(assignTarget.id).length} 个任务，其中待认领{" "}
              {tasksOf(assignTarget.id).filter((t: Task) => t.status === "PENDING_ASSIGN").length} 个
            </Typography.Text>
          )}
        </Space>
      </Modal>

      <Modal
        title={`新建任务 - ${createForProject?.name ?? ""}`}
        open={createForProject != null}
        onCancel={() => setCreateForProject(null)}
        footer={null}
        destroyOnClose
      >
        <Form form={createForm} layout="vertical" onFinish={handleCreateTask}>
          <Form.Item name="sample_id" label="样本" rules={[{ required: true }]}>
            <Select
              options={samples?.map((s) => ({ value: s.id, label: `#${s.id} ${s.sample_code}` }))}
              showSearch
              optionFilterProp="label"
            />
          </Form.Item>
          <Form.Item name="task_type" label="标注模式" rules={[{ required: true }]} initialValue="from_scratch">
            <Select
              options={[
                { value: "from_scratch", label: "从零标注" },
                { value: "ai_assisted", label: "AI预标注+人工修改" },
              ]}
            />
          </Form.Item>
          <Button type="primary" htmlType="submit" block>
            创建
          </Button>
        </Form>
      </Modal>

      <Modal
        title={`批量导入样本到任务 - ${bulkForProject?.name ?? ""}`}
        open={bulkForProject != null}
        onCancel={() => setBulkForProject(null)}
        onOk={handleBulkImport}
        okText={`导入选中的 ${bulkSelected.size} 个`}
        okButtonProps={{ disabled: bulkSelected.size === 0 }}
        confirmLoading={bulkSubmitting}
        width={640}
        destroyOnClose
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          按天勾选整批样本，一次性各建一个覆盖整个样本的任务，不用一个个点「新建任务」。
          已经在这个项目下建过任务的样本会自动跳过（灰色，勾不了）。
        </Typography.Paragraph>
        <Space style={{ marginBottom: 12 }}>
          <Typography.Text>标注模式</Typography.Text>
          <Select
            style={{ width: 200 }}
            value={bulkTaskType}
            onChange={setBulkTaskType}
            options={[
              { value: "from_scratch", label: "从零标注" },
              { value: "ai_assisted", label: "AI预标注+人工修改（建好后自动跑 AI）" },
            ]}
          />
          {bulkTaskType === "ai_assisted" && (
            <Space size={6}><Select {...INFER_SELECT_PROPS} value={createInferMode} onChange={(v) => { setCreateInferMode(v); saveText(CREATE_MODE_KEY, v); }} options={inferOptions} title={hintOf(createInferMode)} /><InferModeHelp /></Space>
          )}
          <Typography.Text>指派给</Typography.Text>
          <Select
            style={{ width: 160 }}
            allowClear
            placeholder="不指派（进公共池）"
            value={bulkAssignee ?? undefined}
            onChange={(v) => setBulkAssignee(v ?? null)}
            options={users
              ?.filter((u) => u.is_active)
              .map((u) => ({ value: u.id, label: u.display_name || u.username }))}
          />
        </Space>
        {renderSamplePicker(bulkSelected, setBulkSelected, alreadyImportedIds)}
      </Modal>

      {/* 按来源清理画面候选。**只删候选，不动片段**——片段是人工成果，
          归人工管；候选是机器的提议，试坏了就该能整批扔掉 */}
      <Modal
        title={`清理候选 - ${purgeTarget?.name ?? ""}`}
        open={purgeTarget != null}
        onCancel={() => setPurgeTarget(null)}
        footer={null}
        width={620}
        destroyOnClose
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="删候选不会动片段"
          description="已确认的候选生成过正式片段，那是人工成果，删候选不会带走它。反过来也一样：删片段不会带走候选——留着的候选会挡住同一段以后再被写进来。"
        />
        {purgeSrc == null ? (
          <Spin />
        ) : (
          <>
            <Checkbox
              checked={purgeDecided}
              onChange={(e) => setPurgeDecided(e.target.checked)}
              style={{ marginBottom: 10 }}
            >
              连<b>已经判过的</b>一起删（已确认 / 已排除 / 待定）
              <Typography.Text type="secondary" style={{ marginLeft: 6, fontSize: 12 }}>
                不勾就只删「待确认」的。推倒重来才勾
              </Typography.Text>
            </Checkbox>
            <Space direction="vertical" style={{ width: "100%" }} size={8}>
              {([
                ["text", "一句话找画面", "项目页那个入口写的"],
                ["image", "用这一张去扩", "工作台里拿一帧去找相似写的"],
                ["similar_old", "画面相似（旧）", "两个入口还没分开时写的，认不出是哪一边"],
                ["model_neg", "负例挖掘模型", "「只补负例候选」写的疑似进食 / 饮水 / 嗅闻；规则候选（姿态像舔、节律像饮水）不在这里，不会被删"],
                ["spot", "抽查", "新模型报了、人工没标、拿来让人对着视频判的片段；删它不会碰别的来源"],
                ["act_scr", "专项·活动里疑似抓挠", "训练数据里标「活动」、模型很有把握判成抓挠的片段，人判是漏标的抓挠还是别的动作；删它不会碰别的来源"],
                ["unl_fill", "补标·未标时间", "模型在没人标过的时间里报的抓挠（抽查约 3/4 是漏标的），确认了写进标注；删它不会碰别的来源"],
              ] as const).map(([key, name, why]) => {
                const s = purgeSrc.sources[key] ?? { total: 0, pending: 0 };
                const n = purgeDecided ? s.total : s.pending;
                return (
                  <Space key={key} style={{ width: "100%", justifyContent: "space-between" }}>
                    <span>
                      <b>{name}</b>{" "}
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        共 {s.total} 条，其中待确认 {s.pending} · {why}
                      </Typography.Text>
                    </span>
                    <Popconfirm
                      title={`删掉 ${n} 条「${name}」候选？`}
                      description="删掉之后这些段可以被重新搜出来、重新写。已确认的那些对应的片段不受影响"
                      okText="删"
                      okButtonProps={{ danger: true }}
                      disabled={n === 0}
                      onConfirm={async () => {
                        setPurgeBusy(true);
                        try {
                          const r = await purgeCandidates(purgeTarget!.id, key, purgeDecided);
                          message.success(`删了 ${r.deleted} 条`);
                          await loadPurge(purgeTarget!.id);
                          refresh();
                        } finally {
                          setPurgeBusy(false);
                        }
                      }}
                    >
                      <Button size="small" danger disabled={n === 0} loading={purgeBusy}>
                        删 {n} 条
                      </Button>
                    </Popconfirm>
                  </Space>
                );
              })}
            </Space>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
              别的来源（AI 预标注、频谱、大模型看视频）共 {purgeSrc.other.total} 条，这里不碰。
            </Typography.Paragraph>
          </>
        )}
      </Modal>

      {/* 项目级「一句话找画面」：第一阶段的落点 */}
      <Modal
        title={`一句话找画面 - ${phraseTarget?.name ?? ""}`}
        open={phraseTarget != null}
        onCancel={() => setPhraseTarget(null)}
        width="100vw"
        style={{ top: 0, maxWidth: "100vw", paddingBottom: 0 }}
        styles={{ body: { height: "calc(100vh - 110px)", overflow: "hidden", padding: "8px 12px" }, content: { borderRadius: 0 } }}
        footer={null}
        destroyOnClose
      >
        {phraseTarget && (
          <ProjectPhraseSearch
            projectId={phraseTarget.id}
            labelNames={labelsOf(phraseTarget.id).filter((l) => l.is_active).map((l) => ({ name: l.display_name, color: l.color }))}
          />
        )}
      </Modal>

      {/* 「大模型看视频找动作」跑完之后的筛选屏：跟「找相似」那一屏同一套操作 */}
      <Modal
        title={`筛一筛：大模型看视频找动作找到的段（项目 #${reviewOpen ?? ""}）`}
        open={reviewOpen != null}
        onCancel={() => { setReviewOpen(null); setReviewFound([]); }}
        width="100vw"
        style={{ top: 0, maxWidth: "100vw", paddingBottom: 0 }}
        styles={{ body: { height: "calc(100vh - 110px)", overflow: "hidden", padding: "8px 12px" }, content: { borderRadius: 0 } }}
        footer={null}
        destroyOnClose
      >
        {reviewLoading ? (
          <Spin />
        ) : reviewOpen != null ? (
          <SeekReviewGrid
            projectId={reviewOpen}
            found={reviewFound}
            labelNames={labelsOf(reviewOpen).filter((l) => l.is_active).map((l) => ({ name: l.display_name, color: l.color }))}
            onWritten={(_n, left) => {
              pollSeek([reviewOpen]);
              if (!left) { setReviewOpen(null); setReviewFound([]); }
              else getVisionSeekFound(reviewOpen).then((r) => setReviewFound(r.found)).catch(() => undefined);
            }}
          />
        ) : null}
      </Modal>

      <Modal
        open={relabelModalPid != null}
        title="改过类别的片段记录（按修改时间倒序，手快点错可随时找回）"
        width={920}
        footer={null}
        onCancel={() => setRelabelModalPid(null)}
      >
        {(() => {
          const origNames = Array.from(new Set(relabelItems.map((x) => x.ai_label_name))).sort();
          const shown = relabelOrigFilter
            ? relabelItems.filter((x) => x.ai_label_name === relabelOrigFilter || x.ai_label_name.startsWith(relabelOrigFilter + "-"))
            : relabelItems;
          const fmtMs = (ms: number) => {
            const s = Math.floor(ms / 1000);
            const m = Math.floor(s / 60);
            return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
          };
          return (
            <Space direction="vertical" style={{ width: "100%" }} size={10}>
              <Space wrap size={8}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  按原类别筛选：
                </Typography.Text>
                <Button size="small" type={!relabelOrigFilter ? "primary" : "default"} onClick={() => setRelabelOrigFilter(null)}>
                  全部 ({relabelItems.length})
                </Button>
                {origNames.map((nm) => (
                  <Button
                    key={nm}
                    size="small"
                    type={relabelOrigFilter === nm ? "primary" : "default"}
                    onClick={() => setRelabelOrigFilter(relabelOrigFilter === nm ? null : nm)}
                  >
                    原·{nm} ({relabelItems.filter((x) => x.ai_label_name === nm).length})
                  </Button>
                ))}
              </Space>
              <Table
                size="small"
                loading={relabelLoading}
                rowKey="item_id"
                dataSource={shown}
                pagination={{ pageSize: 15, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
                locale={{ emptyText: "本项目暂无改过类别的片段" }}
                columns={[
                  {
                    title: "任务 / 样本",
                    width: 240,
                    render: (_: unknown, r: RelabeledSegmentItem) => (
                      <div>
                        <span style={{ fontWeight: 600 }}>#{r.task_id}</span>
                        <div style={{ fontSize: 11, color: "#888" }}>{r.sample_code}</div>
                      </div>
                    ),
                  },
                  {
                    title: "时间段",
                    width: 110,
                    render: (_: unknown, r: RelabeledSegmentItem) => (
                      <span style={{ fontFamily: "monospace", fontSize: 12 }}>
                        {fmtMs(r.start_ms)} - {fmtMs(r.end_ms)}
                      </span>
                    ),
                  },
                  {
                    title: "类别变更",
                    render: (_: unknown, r: RelabeledSegmentItem) => (
                      <Space size={4} wrap>
                        <Tag color="green" style={{ margin: 0 }}>{r.ai_label_name}</Tag>
                        <span style={{ color: "#888" }}>→</span>
                        <Tag color="gold" style={{ margin: 0 }}>{r.label_name}</Tag>
                      </Space>
                    ),
                  },
                  {
                    title: "修改时间",
                    width: 150,
                    render: (_: unknown, r: RelabeledSegmentItem) => (
                      <span style={{ fontSize: 12, color: "#999" }}>{r.touched_at || "-"}</span>
                    ),
                  },
                  {
                    title: "操作",
                    width: 160,
                    render: (_: unknown, r: RelabeledSegmentItem) => (
                      <Space size={4}>
                        <Button
                          size="small"
                          type="link"
                          style={{ padding: "0 4px" }}
                          onClick={async () => {
                            const pid = relabelModalPid!;
                            const cached = tasksOf(pid).find((t) => t.id === r.task_id);
                            if (cached) {
                              openWorkspace(cached, true, pid, { labels: [r.label_id] });
                              setWorkspaceSegId(r.item_id);
                              setRelabelModalPid(null);
                            } else {
                              message.warning(`未在当前加载列表找到任务 #${r.task_id}`);
                            }
                          }}
                        >
                          去看看
                        </Button>
                        <Popconfirm
                          title={`把这条改回原类别「${r.ai_label_name}」？`}
                          okText="改回"
                          cancelText="取消"
                          onConfirm={async () => {
                            const pid = relabelModalPid!;
                            setRevertingItemId(r.item_id);
                            try {
                              await revertRelabeledSegment(pid, r.item_id);
                              message.success(`已将任务 #${r.task_id} 的片段改回「${r.ai_label_name}」`);
                              setRelabelItems((prev) => prev.filter((x) => x.item_id !== r.item_id));
                              refreshTasks([r.task_id]);
                            } finally {
                              setRevertingItemId(null);
                            }
                          }}
                        >
                          <Button size="small" type="link" danger loading={revertingItemId === r.item_id} style={{ padding: "0 4px" }}>
                            一键改回
                          </Button>
                        </Popconfirm>
                      </Space>
                    ),
                  },
                ]}
              />
            </Space>
          );
        })()}
      </Modal>

      <AnnotationWorkspace
        task={workspaceTask}
        initialSegId={workspaceSegId}
        nav={(() => {
          if (!workspaceTask || !workspaceReadOnly) return undefined;
          const { prev, next } = neighborsOf(workspaceTask);
          return {
            prev: prev && { label: navLabel(prev, workspaceTask), onClick: () => openNeighbor(prev) },
            next: next && { label: navLabel(next, workspaceTask), onClick: () => openNeighbor(next) },
          };
        })()}
        focusLabelIds={workspaceFocusLabels}
        focusCandLabels={workspaceFocusCands}
        initialCandFilter={fillOnly || (workspaceTask && filterOf(workspaceTask.project_id).fill) ? "fill" : undefined}
        labels={workspaceLabels}
        readOnly={workspaceReadOnly}
        jumpToFocus={workspaceJump}
        onEditAgain={workspaceReadOnly && canEditAgain(workspaceTask)
          ? () => handleEditAgain(workspaceTask!, (t) => { setWorkspaceReadOnly(false); setWorkspaceTask(t); })
          : undefined}
        // 关掉也刷一遍：中途改过类别、删过段，不刷的话列表上的数还是进去之前那份
        onClose={() => { const id = workspaceTask?.id; setWorkspaceTask(null); if (id != null) refreshTasks([id]); }}
        onSaved={() => workspaceTask && refreshTasks([workspaceTask.id])}
        onSubmitted={() => workspaceTask && refreshTasks([workspaceTask.id])}
      />
    </div>
  );
}
