import request from "@/utils/request";
import type { SimilarHit } from "@/api/candidates";
import type { Project } from "@/types";

export const listProjects = () => request.get<never, Project[]>("/projects");

export const createProject = (body: { name: string; description?: string }) =>
  request.post<never, Project>("/projects", body);

export const updateProject = (id: number, body: Partial<Pick<Project, "name" | "description" | "is_active" | "model_neg">>) =>
  request.patch<never, Project>(`/projects/${id}`, body);

export const deleteProject = (id: number) => request.delete<never, DeleteProgress>(`/projects/${id}`);
/** 后台删除项目的进度：排队 / 删到第几个任务 / 删完 / 失败 */
export interface DeleteProgress { project_id: number; name: string; status: "queued" | "running" | "done" | "error"; done: number; total: number | null; error: string | null }
export const deleteProgress = () => request.get<never, DeleteProgress[]>("/projects/delete-progress", { silent: true } as never);

/** 把混了好多天的老项目按采集日期拆成一天一个项目（副本进新项目，原项目不动） */
export const splitProjectByDate = (id: number) =>
  request.post<never, {
    created: { id: number; name: string; date: string; n_tasks: number }[];
    skipped_no_date: number;
    source: { id: number; name: string };
  }>(`/projects/${id}/split-by-date`, undefined, { timeout: 600_000 });

/** 撤销拆分：拆出来的子项目整个删掉，原项目回到原样 */
export const unsplitProject = (id: number) =>
  request.post<never, { removed: { id: number; name: string; n_tasks: number }[]; moved_back: number }>(
    `/projects/${id}/unsplit`, undefined, { timeout: 600_000 });

export interface PrelabelProgress {
  status: "idle" | "running" | "done" | "cancelled" | "error";
  /** 排队中：同时跑预标注的项目数满了，在等前面的（status 仍是 running） */
  queued?: boolean;
  project_id: number;
  total: number;
  processed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  current_task_id: number | null;
  current_sample_code: string | null;
  detail: string[];
  unmatched_labels: string[];
  error_message: string | null;
  elapsed_sec: number;
  estimated_remaining_sec: number | null;
  ai_wait_sec: number;
  batches_done: number;
  finished_at: number | null;
  failure_reasons?: string[];
  models?: {
    primary: { label: string; model_full?: string; postproc?: string; mode?: string | null; model_file?: string | null; at?: string | null; succeeded?: number } | null;
    aux: Array<{ label: string; kind: string; model_full?: string; postproc?: string; mode?: string | null; model_file?: string | null; at?: string | null; succeeded?: number }>;
  } | null;
}

/** 项目下待认领/标注中且没人动过的任务批量跑 AI 预标注（后台），用 status 轮询进度 */
/** 版本可以是算法服务（imu_train 的 label_service）的后处理 mode，
 *  也可以是 srv:<标签> / edge:<标签>。
 *  端侧那几个是运行时才知道的（问服务），所以只能是 string——
 *  写成联合类型的话每加一个端侧模型都要改前端代码。 */
export type InferMode = string;

/** keepHuman：有人工标注的任务不跳过——片段一条不动，只把这次跑出来的疑似片段补进去
 *  negOnly：只补负例片段——模型判成负例（进食 / 饮水 / 嗅闻…）的那几段直接写成 AI 片段，别的一律不动 */
export const startProjectPrelabel = (id: number, overwriteAi = false, mode: InferMode = "stable", keepHuman = false,
                                     negOnly = false, supplementOnly = false) =>
  request.post<never, { started: boolean; queued: boolean }>(`/projects/${id}/ai-prelabel`, {
    overwrite_ai: overwriteAi,
    mode,
    keep_human: keepHuman,
    neg_only: negOnly,
    supplement_only: supplementOnly,
  });

export const getProjectPrelabelStatus = (id: number) =>
  request.get<never, PrelabelProgress>(`/projects/${id}/ai-prelabel/status`);

/** 停掉正在跑的批量预标注。已发出去的那一批停不下来，是「跑完这批就停」 */
export const cancelProjectPrelabel = (id: number) =>
  request.post<never, { stopped: boolean }>(`/projects/${id}/ai-prelabel/cancel`);

/** 跑完一次记一条：总耗时、AI 等待耗时、数量，慢了好拿数字去反馈 */
export interface PrelabelRun {
  id: number;
  finished_at: string | null;
  status: string;
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  elapsed_sec: number;
  ai_wait_sec: number;
  batches: number;
  batch_size: number;
  avg_sec_per_task: number | null;
  unmatched_labels: string[];
  /** 这一批用的哪个版本（stable / viterbi / raw）和哪个模型文件 */
  mode?: string | null;
  model_path?: string | null;
  error_message: string | null;
}

export const getProjectPrelabelHistory = (id: number) =>
  request.get<never, PrelabelRun[]>(`/projects/${id}/ai-prelabel/history`);

/** 把项目下的任务一次性指派给某人；user_id 传 null 表示收回指派 */
export const assignProject = (id: number, userId: number | null, includeClaimed = false) =>
  request.post<never, { assigned: number; skipped: number }>(`/projects/${id}/assign`, {
    user_id: userId,
    include_claimed: includeClaimed,
  });

// ── 大模型看视频找动作（视觉大模型走 API） ───────────────────────────────────

export interface VisionSeekProgress {
  status: "idle" | "running" | "paused" | "done" | "cancelled" | "error";
  project_id: number;
  dry_run: boolean;
  total: number;
  processed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  /** 写进去的候选条数 */
  candidates: number;
  /** 本地筛出来会送的段数（dry_run 看这个） */
  clips_candidate: number;
  /** 真送去问模型的段数 */
  clips_sent: number;
  /** 模型这 N 段是怎么答的。**没有这几个数，「0 条候选」没法解释**：
   *  判 none（模型看了，觉得不是）／看不清（画面太小太暗，该修裁图那层）／
   *  判出来了但没过置信度线（调 min_conf 就能看到）／调用失败（服务问题）——
   *  四种的解法完全不同，混成一个 0 全白搭 */
  ans_label?: number;
  ans_unclear?: number;
  ans_lowconf?: number;
  ans_error?: number;
  /** 估算花了多少美元（数量级，账以 Anthropic 后台为准） */
  est_usd: number;
  current_task_id: number | null;
  current_sample_code: string | null;
  labels: string[];
  /** 用的哪家哪个模型，如 anthropic:claude-opus-5；空 = 视觉服务环境变量里那把 */
  llm: string | null;
  detail: string[];
  error_message: string | null;
  elapsed_sec: number;
  finished_at: number | null;
  /** 这一轮是不是「先筛一遍再写」 */
  review?: boolean;
  /** 待筛的段有几条（列表走 /vision-seek/found 单独取，状态里只报个数） */
  found?: number;
  /** 视觉服务那边找片段能不能用（没配 key / 没起服务）；providers 有值 = 新版，支持选模型 */
  service?: { available: boolean; error?: string | null; model?: string; providers?: string[] };
}

export interface VisionSeekRequest {
  task_ids?: number[];
  /** 只找这几个父类（舔身体/啃身体/抓挠/蹭身体）；留空 = 项目里有的全找 */
  labels?: string[];
  /** 部位送到第几层：0 不问部位 / 1 大区域 / 2 具体部位（默认）/ 3 连左右 */
  part_depth?: number;
  /** 样本表的三个**槽位**之一，或 "all"（能对上 IMU 的那几路都跑）。
   *  注意这不是机位号：狗场的 cam2 往往是天花板公共区 */
  cam?: "cam1" | "cam2" | "cam3" | "all";
  /** 只跑这几个「场地·机位」（如「狗场2/cam4」）。空 = 不限。
   *  跟 cam 正交：cam 是配对规则，这个是范围 */
  scopes?: string[];
  /** 每个视频最多送多少段去问模型——花费上限 */
  max_clips?: number;
  min_conf?: number;
  /** 只做本地筛选、不问模型、不写候选：先看会送多少段 */
  dry_run?: boolean;
  /** 用哪家的哪个模型（「大模型 API」页配的）；不传 = 视觉服务环境变量里那把 Claude key */
  provider?: string;
  model?: string;
  /** 先筛一遍再写：跑完不直接写候选，把找到的段摆成一屏让人勾 */
  review?: boolean;
}

/** review 模式跑完之后待人筛的一段 */
export interface SeekFound {
  task_id: number;
  sample_code: string | null;
  path: string;
  /** 这一段在哪份样本的哪一路：左边循环播这几秒用 */
  sample_id?: number | null;
  cam?: string | null;
  label_name: string;
  start_ms: number;
  end_ms: number;
  /** 这一段的中点（秒）：取缩略图用 */
  t: number;
  confidence: number | null;
  evidence: string | null;
}

export const getVisionSeekFound = (id: number) =>
  request.get<never, { found: SeekFound[]; total: number; review: boolean }>(`/projects/${id}/vision-seek/found`);

/** 把人勾中的段写成候选（只加不删） */
export const writeVisionSeekPicks = (id: number, picks: (SeekFound & { label_name: string })[]) =>
  request.post<never, { written: number; left: number }>(`/projects/${id}/vision-seek/write`, { picks });

// ── 项目级「一句话找画面」 ─────────────────────────────────────────
// 想找「一张狗咬尾巴的图」时，人手上还没有任何样例，也不该先随便挑个任务
// 打开工作台再去里面找这个功能。这里不挑任务、不要样例帧，直接搜整个项目。

export const projectSimilarSearch = (id: number, body: {
  text: string; top_k?: number; min_score?: number; gap_s?: number;
  center?: boolean; pose_w?: number; part?: string;
  /** 只搜这几个「场地·机位」（scopes 里给的 key）。空 = 全搜 */
  scopes?: string[];
}) =>
  request.post<never, {
    hits: SimilarHit[]; searched: number; missing: number; centered: boolean; pose_used: boolean;
    /** 有几路索引是旧版（没有「没抠背景」那一列），这次退回抠图那一列搜的 */
    old_index?: number;
    /** 这次一句话搜比的是哪一列：原图 / 抠图 */
    text_space?: string | null;
    /** 搜过的里面有几路是快档（约 12 秒一帧）：搜不到不等于素材里没有 */
    coarse?: number;
    /** 这个项目里有哪些「场地·机位」、各几路。**按全量给**，跟本次筛没筛无关——
     *  不然筛过一次之后下拉里只剩选中的那个，人再也切不回去 */
    scopes?: { key: string; label: string; videos: number }[];
    scope_used?: string[];
  }>(`/projects/${id}/similar-search`, body, { timeout: 120000 });

/** 勾中的帧 → 候选。[[任务号, 路径, 秒, 类别名], …]，类别各按各的 */
export const projectSimilarWrite = (id: number, picks: [number, string, number, string][], gapS?: number) =>
  request.post<never, {
    written: number;
    /** 合出来几段 */
    segments?: number;
    /** 其中几段因为跟已有候选重叠而没重复写。写了 0 条时就靠它解释 */
    skipped_existing?: number;
    /** 写进了哪几个任务、各几条。只说「写了 N 条」人不知道去哪找 */
    tasks?: { task_id: number; n: number }[];
    /** 被挡下来的段，挡它的那条候选是哪一条（任务、时间、状态）。
     *  只说「之前已经写过了」没用：人删掉的是片段，挡路的是留着的候选，
     *  而且多半已经不在「待确认」里，他照着提示去找只会找不到 */
    blocked?: {
      /** label_name = 挡路那条标的；want_label = 这次想标的。两个不一样 =
       *  同一段换了个部位重写，那是「改类别」，不是新的一段 */
      task_id: number; label_name: string; want_label?: string;
      start_time_ms: number; end_time_ms: number;
      status: string; reason?: string | null;
      want_start_ms: number; want_end_ms: number;
    }[];
  }>(`/projects/${id}/similar-write`, { picks, gap_s: gapS });

/** 这个项目的标签是从哪个模板来的、还有多少条跟着它。
 *  「标签模板」那一栏是个套用动作、不是项目上存着的字段，所以「现在用的是哪个」
 *  只能顺着每条标签记的来源条目数出来。改过颜色的会断开跟随，所以要分开报 */
export const getProjectLabelTemplate = (id: number) =>
  request.get<never, {
    total: number;
    templates: { id: number; name: string; labels: number }[];
    unlinked: number;
  }>(`/projects/${id}/label-template`);

/** cam1/cam2/cam3 这三个**槽位**各装了什么。
 *  那不是机位号：导入时是把这只狗该看的几路按机位号从小到大塞进三个槽位的，
 *  所以狗场的「cam2」往往是天花板公共区，影棚的「cam2」只是另一个角度 */
export const getCamSlots = (id: number) =>
  request.get<never, {
    slots: { slot: string; videos: number; own: number; public: number;
             cams: { label: string; videos: number }[] }[];
    /** 扁平的「场地·机位」清单：界面按这个给人选。
     *  **槽位不该出现在人眼前**——它是导入时的装箱顺序（影棚和狗场恰好都被塞进
     *  第 1 个槽位），跟现场没有对应关系 */
    scopes?: { key: string; label: string; videos: number; public: number }[];
    samples: number;
  }>(`/projects/${id}/cam-slots`);

/** 画面来源的候选各有多少条、其中多少还没判过。
 *  similar_old = 两个入口还没分开时写的，认不出是哪一边，所以单独一档 */
export const getCandidateSources = (id: number) =>
  request.get<never, {
    sources: Record<"text" | "image" | "similar_old" | "model_neg" | "spot" | "act_scr" | "unl_fill", { total: number; pending: number }>;
    other: { total: number; pending: number };
  }>(`/projects/${id}/candidate-sources`);

/** 按来源整批删掉画面候选。默认只删没判过的——已确认/已排除/待定是人的判断。
 *  删候选**不会动**它确认出来的片段：那是人工成果 */
export const purgeCandidates = (id: number, source: string, includeDecided: boolean) =>
  request.post<never, { deleted: number }>(`/projects/${id}/candidates/purge`,
    { source, include_decided: includeDecided });

export const startVisionSeek = (id: number, body: VisionSeekRequest) =>
  request.post<never, { started: boolean }>(`/projects/${id}/vision-seek`, body);

export const getVisionSeekStatus = (id: number) =>
  request.get<never, VisionSeekProgress>(`/projects/${id}/vision-seek/status`);

export const pauseVisionSeek = (id: number) =>
  request.post<never, { paused: boolean }>(`/projects/${id}/vision-seek/pause`);

export const resumeVisionSeek = (id: number) =>
  request.post<never, { resumed: boolean }>(`/projects/${id}/vision-seek/resume`);

export const cancelVisionSeek = (id: number) =>
  request.post<never, { stopped: boolean }>(`/projects/${id}/vision-seek/cancel`);


// ── 画面向量索引（以图搜图 / 一句话搜的前提） ────────────────────────

export interface VisionIndexProgress {
  /** 这一轮建的是哪一档：fine 每秒一帧 / fast 只取关键帧 */
  mode?: "fine" | "fast";
  /** paused：正在建的那几路建完就停在那，「继续」接着建 */
  status: "idle" | "running" | "paused" | "done" | "cancelled" | "error";
  project_id: number;
  cam: string;
  total: number;
  processed: number;
  built: number;
  cached: number;
  skipped: number;
  failed: number;
  current: string | null;
  detail: string[];
  error_message: string | null;
  elapsed_sec: number;
  finished_at: number | null;
  service?: { available: boolean; error?: string | null; model?: string; indexed_videos?: number };
}

/** cam：all = 样本有几路建几路；cam1/2/3 是样本里的槽位（视角1/2/3），不是现场摄像头编号 */
export const startVisionIndex = (id: number, body: {
  task_ids?: number[]; cam?: string; force?: boolean;
  /** fine = 每秒一帧（慢、全）；fast = 只解关键帧（快、稀，约 12 秒一帧，短动作会漏） */
  mode?: "fine" | "fast";
}) =>
  request.post<never, { started: boolean }>(`/projects/${id}/vision-index`, body);

export const getVisionIndexStatus = (id: number) =>
  request.get<never, VisionIndexProgress>(`/projects/${id}/vision-index/status`);

/** 停止：立刻，正在建的那几路也掐掉；建好的保留 */
export const cancelVisionIndex = (id: number) =>
  request.post<never, { stopped: boolean }>(`/projects/${id}/vision-index/cancel`);

export const pauseVisionIndex = (id: number) =>
  request.post<never, { paused: boolean }>(`/projects/${id}/vision-index/pause`);

export const resumeVisionIndex = (id: number) =>
  request.post<never, { resumed: boolean }>(`/projects/${id}/vision-index/resume`);

// ── 隐私遮罩（只有超级管理员）──
export interface PrivacyMaskStatus {
  enabled: boolean;
  available: boolean;
  error: string | null;
  service_error: string | null;
  total: number; done: number; queued: number; running: number; failed: number; none: number;
  running_items: { path: string; stage: string | null; progress: number | null }[];
  failed_items: { path: string; error: string | null }[];
  /** 视觉服务同时做几路 */
  workers?: number | null;
  /** 整个遮罩队列暂停着 */
  paused?: boolean;
  /** 「先试这个任务」那一个任务的进度 */
  trial?: (Omit<PrivacyMaskStatus, "enabled" | "available" | "error" | "trial" | "workers"> & { task_id: number }) | null;
}
export const getPrivacyMask = (id: number, trialTaskId?: number | null) =>
  request.get<never, PrivacyMaskStatus>(`/projects/${id}/privacy-mask`,
    { silent: true, params: trialTaskId ? { trial_task_id: trialTaskId } : undefined } as never);
export const runPrivacyMask = (id: number, body: { force?: boolean; pad?: number; hold_s?: number; shape?: "seg" | "box"; task_ids?: number[] }) =>
  request.post<never, { queued: number; skipped: number; total: number }>(`/projects/${id}/privacy-mask/run`, body);
export const togglePrivacyMask = (id: number, enabled: boolean) =>
  request.put<never, { enabled: boolean }>(`/projects/${id}/privacy-mask`, { enabled });
export const controlPrivacyMask = (id: number, action: "pause" | "resume" | "cancel") =>
  request.post<never, { paused?: boolean; removed?: number; stopping?: number }>(`/projects/${id}/privacy-mask/control`, { action });


export interface StaleProjectItem {
  project_id: number;
  project_name: string;
  n_tasks: number;
  missing_samples_count: number;
  new_unprelabeled_tasks: number;
  collector_pending_files: number;
  collector_pending_detail: { collector: string; missing: number; total: number }[];
  last_prelabel_at: string | null;
  reasons: string[];
}

export interface StaleProjectsResp {
  checked: number;
  stale_count: number;
  items: StaleProjectItem[];
}

export const getProjectsStaleCheck = () =>
  request.get<never, StaleProjectsResp>("/projects/stale-check", { silent: true } as never);

export const syncAndPrelabelProject = (projectId: number, overwriteAi = false) =>
  request.post<never, { added_tasks: number; started: boolean; queued: boolean; models?: string[] }>(
    `/projects/${projectId}/sync-and-prelabel`,
    { overwrite_ai: overwriteAi },
  );

export interface AutoDailyDayInfo {
  date: string;
  ready: boolean;
  stage: "recording" | "transferring" | "collector_offline" | "unsynced" | "settling" | "ready";
  reason: string;
  scan_age_s: number;
  collectors: { collector_id: string; day_dir: string; keep_files: number; synced_files: number; missing_files: number; mismatch_files: number; nas_status: string }[];
  active_jobs: { collector_id: string; action: string; status: string; percent: number; copied_files: number; need_files: number; message: string }[];
  nas_dirs: string[];
  nas_csv_files: number;
  nas_mp4_files: number;
  nas_temp_files: number;
  quiet_sec: number;
  db_samples_count: number;
  existing_project_id: number | null;
  existing_project_tasks: number;
  missing_in_project: number;
  prelabel_status: string;
}

export interface AutoDailyConfig {
  enabled: boolean;
  primary_mode: string;
  aux_modes: string[];
  template_id: number | null;
  assigned_to: number | null;
  earliest_hour: number;
  earliest_minute: number;
  quiet_minutes: number;
  require_all_sites: boolean;
  auto_supplement: boolean;
  auto_from_date: string;
  running: boolean;
  last_check_at: string;
  last_status: string;
  last_target_date: string;
  last_message: string;
  history: { at: string; date: string; action: string; project_id: number; tasks: number; primary_mode: string; aux_modes: string[]; trigger: string }[];
}

export interface AutoDailyDashboard {
  config: AutoDailyConfig;
  today: AutoDailyDayInfo;
  yesterday: AutoDailyDayInfo;
  recent_days: AutoDailyDayInfo[];
}

export const getAutoDailyProject = () =>
  request.get<never, AutoDailyDashboard>("/projects/auto-daily", { silent: true, timeout: 60000 } as never);

export const updateAutoDailyProject = (patch: Partial<AutoDailyConfig> & { clear_template?: boolean; clear_assigned_to?: boolean }) =>
  request.post<never, AutoDailyDashboard>("/projects/auto-daily", patch, { timeout: 60000 } as never);

export const runAutoDailyProject = (dates?: string[], forceIgnoreNas = false) =>
  request.post<never, { started: boolean; message?: string; results: { date: string; action: string; project_id?: number; tasks_added?: number; reason: string }[]; dashboard: AutoDailyDashboard }>(
    "/projects/auto-daily/run",
    { dates, force_ignore_nas: forceIgnoreNas, trigger: "manual" },
    { timeout: 600000 } as never,
  );

export interface AllProjectsJobsStatus {
  prelabel: Record<string, PrelabelProgress>;
  seek: Record<string, VisionSeekProgress>;
  index: Record<string, VisionIndexProgress>;
}

export const getProjectsJobsStatus = (ids: number[]) =>
  request.get<never, AllProjectsJobsStatus>("/projects/jobs-status", { params: { ids: ids.join(",") } });

export interface RelabeledSegmentItem {
  item_id: number;
  task_id: number;
  sample_code: string;
  start_ms: number;
  end_ms: number;
  ai_label_id: number;
  ai_label_name: string;
  label_id: number;
  label_name: string;
  seg_status: string | null;
  touched_at: string | null;
  touched_by_name: string | null;
}

export const listRelabeledSegments = (projectId: number) =>
  request.get<never, { total: number; items: RelabeledSegmentItem[] }>(
    `/projects/${projectId}/relabeled-segments`,
  );

export const revertRelabeledSegment = (projectId: number, itemId: number) =>
  request.post<never, { item_id: number; from_label_id: number; label_id: number; label_name: string }>(
    `/projects/${projectId}/relabeled-segments/${itemId}/revert`,
  );
