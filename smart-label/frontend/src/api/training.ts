import request from "@/utils/request";

/** 从审核通过的任务导出的训练数据集（落在 NAS 的 data_train/<name>/） */
export interface TrainDataset {
  name: string;
  date_from: string;
  date_to: string;
  project_id: number | null;
  include_submitted: boolean;
  public?: { source?: string; license?: string; cite?: string; n_dogs?: number; note?: string };
  sample_rate_hz?: Record<string, number>;
  wear_position?: string;
  archived?: boolean;
  note?: string;
  /** approved = 整份审完的任务；reviewed = 只取人确认过的片段
   *  （点过「通过」/ 改过 / 人自己画的。只是打开看过没点的不算） */
  scope?: "approved" | "reviewed" | "seg_approved" | "pool" | "public";
  /** reviewed 模式下跳过了多少条"没人看过的 AI 片段" */
  n_untouched_skipped?: number;
  /** 被判「待定」而挖掉的段数 */
  n_uncertain_excluded?: number;
  /** 采集掉数据挖掉了多少分钟 */
  missing_excluded_min?: number;
  /** 同类别压在一起、并成一段的次数 */
  n_merged_overlaps?: number;
  /** 不同类别压在一起的处数（矛盾标注，要回工作台改） */
  n_label_conflicts?: number;
  n_dirty?: number;
  n_dirty_severe?: number;
  /** 因为类别冲突挖掉了多少秒 */
  label_conflict_excluded_sec?: number;
  /** 类别冲突的明细：前端按它把工作台开到出问题的时刻 */
  conflicts?: {
    task_id: number;
    sample_code: string;
    label_a: string;
    label_b: string;
    start_ms: number;
    end_ms: number;
    seconds: number;
  }[];
  /** 互斥轨的折叠（老数据集没有这几个字段） */
  flatten?: boolean;
  track_priority?: string[];
  /** 低优先级轨被高优先级轨盖掉的秒数（卧着舔前爪：那几秒归「舔」，「卧」让出） */
  flattened_sec?: number;
  /** 各轨各导了几段（"-" 是没分轨的） */
  tracks?: Record<string, number>;
  /** 设备轨（颈圈松动）单独导了几段，不进 22 类 */
  n_device_segments?: number;
  n_tasks: number;
  n_segments: number;
  total_hours: number;
  labels: Record<string, number>;
  /** 每个类别的总时长（秒）。均不均衡按时长看 */
  label_seconds?: Record<string, number>;
  /** 只要片段审核通过的：没通过（待审 / 退回）而没导出的条数 */
  n_unapproved_skipped?: number;
  /** 按层级汇总：大类 → 细类 → …，每层含它底下所有细类（老数据集没有） */
  label_tree?: LabelTreeNode[];
  /** 减量前的层级树：滑块的上限（没减量时跟 label_tree 一样） */
  label_tree_before?: LabelTreeNode[];
  /** 减量：选了哪些类别、各从多少减到多少 */
  reduce?: {
    labels: string[];
    factor: number;
    result: { label: string; before_sec: number; after_sec: number; before_n: number; after_n: number; target_sec: number; /** 抽出来的小块来自几个原片段 */ from_segs?: number }[];
  };
  /** 只预览没落盘的那次返回 true */
  dry_run?: boolean;
  warnings: string[];
  exported_at: string;
  export_json: string;
}

export interface LabelTreeNode {
  label: string;
  n: number;
  sec: number;
  depth: number;
  children?: LabelTreeNode[];
}

export interface ModelVersion {
  id: number;
  algo_job_id: number;
  status: "queued" | "running" | "done" | "failed";
  model_type: string;
  model_version: string | null;
  model_path: string | null;
  error: string | null;
  note?: string | null;
  dataset_spec: string;
  metrics: string | null;
  /** 启用了才出现在项目的「版本」下拉里 */
  listed?: boolean;
  created_at: string;
  updated_at: string;
}

export const listDatasets = () => request.get<never, TrainDataset[]>("/model-versions/datasets");

export const exportDataset = (body: {
  name: string;
  // 日期和项目都可以不给：项目名跟日期不是一回事（导进来的是日期区间、
  // 还有按狗命名的），只按日期圈不准。两个都给就是"且"，都不给就是全部。
  date_from?: string | null;
  date_to?: string | null;
  project_ids?: number[];
  include_submitted?: boolean;
  scope?: "approved" | "reviewed" | "seg_approved" | "pool";
  /** 从数据池挑（scope=pool）：只要这几只狗 / 这几种原始采样率 / 这几个类别（含细类） */
  dog_ids?: number[];
  sites?: string[];
  dog_sizes?: string[];
  sample_hz?: number[];
  label_names?: string[];
  /** 只导不短于这么多秒的片段（长片段往往更干净） */
  min_seg_sec?: number;
  /** 分了互斥轨的项目：按优先级折叠成一个时刻一个标签（默认 true）；false = 各轨原样导，给分轨训练用 */
  flatten?: boolean;
  /** 折叠优先级，前面的赢；默认 行为 > 运动 > 姿态 */
  track_priority?: string[];
  /** 减量：这几个类别太多，按段抽掉一部分 */
  reduce_labels?: string[];
  /** 降到「其余最大类」的几倍以内 */
  reduce_factor?: number;
  /** 手动定的：{大类: 留多少秒}（预览表里拖滑块） */
  reduce_targets?: Record<string, number>;
  /** 只预览：照常挑数据、算统计，不落盘 */
  dry_run?: boolean;
}) => request.post<never, TrainDataset>("/model-versions/datasets", body, { timeout: 600_000 });

/** 导出文件里的片段（用来核对这份数据集到底装了什么） */
export interface DatasetSegment {
  task_id: number;
  sample_code: string;
  /** 根那一级（老字段，含义不变） */
  label: string;
  /** 整条链：[抓挠, 抓挠-躯干]。只显示根的话，跟上面按类别统计出来的
   *  「抓挠-躯干 15」对不上，人会以为二级标签没导进去 */
  labels?: string[];
  start: string;
  end: string;
  seconds: number | null;
  /** 相对 CSV 起点的毫秒；老数据集没有 */
  start_ms?: number | null;
  end_ms?: number | null;
  /** 对回数据库里那条标注的 id；导出时拆 / 合出来的段对不上，是 null（标不了） */
  item_id?: number | null;
  /** 数据池复审状态：in = 已入池 / seen = 看过没放入 / bad = 错乱 / none = 没看过；
   *  null = 对不上数据库里的标注，标不了 */
  review_state?: "in" | "seen" | "bad" | "none" | null;
  seg_status?: string | null;
  pool_state?: string | null;
  seg_key?: string;
  dog_name?: string | null;
  dog_size?: string | null;
  site_name?: string | null;
  checked?: boolean;
  checked_scope?: "local" | "global" | null;
  checked_source?: string | null;
  checked_by_name?: string | null;
  checked_at?: string | null;
  dirty_reason?: string | null;
  dirty_level?: "error" | "warning" | null;
}

/** 数据集里的一键去重结果（改的是源标注，要重新导出才生效） */
export interface DatasetDedupeResult {
  tasks: number;
  tasks_changed: number;
  merged: number;
  removed_parent: number;
  conflicts_left: number;
  not_found: number;
  need_reexport: boolean;
}

export const getDatasetSegments = (name: string) =>
  request.get<never, {
    total: number;
    truncated: boolean;
    rows: DatasetSegment[];
    /** 按复审状态数的条数（没匹配上数据库的算 unmatched） */
    state_counts?: Record<"in" | "seen" | "bad" | "none" | "unmatched", number>;
    n_checked?: number;
    global_checked_item_ids?: number[];
  }>(
    `/model-versions/datasets/${encodeURIComponent(name)}/segments`
  );

export const globalCheckItems = (item_ids: number[], checked: boolean, source = "工作台抽检") =>
  request.post<never, { count: number }>("/model-versions/global-check-items", { item_ids, checked, source });

export const checkDatasetSegments = (name: string, keys: string[], checked: boolean, item_ids?: number[]) =>
  request.post<never, { n_checked: number }>(
    `/model-versions/datasets/${encodeURIComponent(name)}/check-segments`,
    { keys, checked, item_ids: item_ids?.length ? item_ids : undefined }
  );

export const syncDatasetConflicts = (name: string) =>
  request.post<never, { resolved: number; remaining: number }>(
    `/model-versions/datasets/${encodeURIComponent(name)}/sync-conflicts`
  );

export const removeDatasetSegments = (name: string, keys: string[]) =>
  request.post<never, { removed: number; n_tasks: number; n_segments: number; total_hours: number }>(
    `/model-versions/datasets/${encodeURIComponent(name)}/remove-segments`,
    { keys }
  );

/** 数据集一键去重：对文件里的每个任务合并同类别重叠段 / 去掉被细类盖住的粗类段 */
export const dedupeDataset = (name: string) =>
  request.post<never, DatasetDedupeResult>(
    `/model-versions/datasets/${encodeURIComponent(name)}/dedupe`,
    undefined,
    { timeout: 600_000 }
  );

/** 数据集体检结果 */
export interface DatasetCheck {
  n_segments: number;
  n_exact_dups: number;
  exact_dups: { task_id: number; label: string; start: string; end: string; count: number }[];
  n_overlaps: number;
  overlaps: {
    task_id: number;
    sample_code: string;
    label_a: string; start_a: string; end_a: string;
    label_b: string; start_b: string; end_b: string;
    overlap_sec: number;
    same_label: boolean;
  }[];
  n_bad_range: number;
  bad_range: DatasetSegment[];
  n_shared_samples: number;
  shared_samples: { sample_code: string; task_ids: number[] }[];
}

/** 大类底下的一个细类（整条链的最后一级）。没打过二级标签的那部分叫
 *  「X（未细分）」，不能省——省了各细类加起来就对不上大类 */
export type LabelStatChild = {
  label: string;
  is_root_only: boolean;
  /** 整条链 [舔, 舔-前爪, 舔-前左爪]：「并进上一级」要知道上一级是谁（老后端没有） */
  chain?: string[];
  n_segments: number;
  /** 比训练窗口（2 秒）短的片段数：不补齐会在训练时被丢掉 / 吞掉（老后端没有） */
  n_short?: number;
  seconds: number;
  /** 占**本大类**的百分比，不是占全局：要回答的是"抓挠里头颈耳占多少" */
  pct_in_parent: number;
  by_dataset: Record<string, number>;
};

export type LabelStatRow = {
  label: string;
  n_segments: number;
  /** 比训练窗口（2 秒）短的片段数（老后端没有） */
  n_short?: number;
  seconds: number;
  hours: number;
  pct: number;
  by_dataset: Record<string, number>;
  /** 细类摊开。**大类够不等于细类够**——抓挠 1125 秒看着充足，
   *  摊到头颈耳/躯干/肩胸上可能某一类只有几秒。老数据集回不出这个字段。
   *
   *  **不叫 children**：antd 的 Table 会把 dataSource 里的 children 当成树形
   *  子行自动展开，跟下面自己写的明细表叠在一起，每个细类出现两次。 */
  sub_labels?: LabelStatChild[];
};
export type LabelStats = {
  datasets: string[];
  missing: string[];
  total_hours: number;
  total_segments: number;
  rows: LabelStatRow[];
};

/** 按类别统计一批数据集的段数/时长/占比。names 为空 = 全部数据集。 */
export const datasetStats = (names?: string[]) =>
  request.get<never, LabelStats>("/model-versions/dataset-stats", {
    params: names?.length ? { names: names.join(",") } : {},
  });

export const checkDataset = (name: string) =>
  request.get<never, DatasetCheck>(`/model-versions/datasets/${encodeURIComponent(name)}/check`, {
    timeout: 120_000,
  });

/** 删掉 NAS 上这份导出（data_train/<名字>/）。训练记录不动 */
export const deleteDataset = (name: string) =>
  request.delete<never, null>(`/model-versions/datasets/${encodeURIComponent(name)}`);

export const listModelVersions = () => request.get<never, ModelVersion[]>("/model-versions");

/** 训练时那张类别重映射表。`table` 里没有的类别，训练脚本会把那些样本丢掉，
 *  只在训练日志里打一句——界面要靠它写清"这一类最后会变成什么"。 */
export type TrainRemap = {
  available?: boolean;
  error?: string;
  path?: string;
  /** {原始类别名: 训练类别名} */
  table: Record<string, string>;
  /** 训练最终的那几类（活动 / 睡觉 / 抓挠 / 未佩戴），当"映射到"的候选 */
  classes: string[];
};

export const trainRemap = () => request.get<never, TrainRemap>("/model-versions/train-remap");

export const submitTrain = (body: {
  dataset: {
    date: string;
    export_json?: string | null;
    extra_date?: string[];
    /** 一起训练的其它数据集（各带自己的 json 和采样率） */
    extra_datasets?: { date: string; export_json: string; source_hz?: number | null; exclude_classes?: string[] }[];
    /** 类别归并 {原名: 新名}，AI 服务整理数据时改写，不动 NAS 上的导出 */
    label_remap?: Record<string, string>;
    /** 用几轴：6=加速度+陀螺仪，3=只用加速度（端侧没有陀螺仪时用） */
    axes?: number;
    /** 输入通道：tilt=重力对齐+姿态角（老）；inv=方向无关，佩戴方向不影响识别 */
    channel_mode?: "tilt" | "inv";
    /** 训练集旋转增强：每窗另加几份随机 3D 旋转 */
    rot_aug?: number;
    /** 短促动作补齐的类别（甩动…），见 imu_train labelstudio_to_custom._extract_short_event */
    short_labels?: string[];
    window_s?: number | null;
    stride_s?: number | null;
    label_mode?: "majority" | "center" | null;
    model_params?: { n_estimators?: number | null; max_depth?: number | null; min_samples_leaf?: number | null; max_features?: string | null } | null;
    /** 新版训练流程（imu_train train_v2.py）："v2"；细分训练的类别；输出校准系数 */
    pipeline?: "v2" | null;
    fine_labels?: string[] | null;
    class_scale?: Record<string, number> | null;
    /** v2：不用重力绝对大小那几维特征（跟各个项圈的校准有关） */
    drop_gravity_level?: boolean;
    /** v2：静止 / 活动按动作强度分的阈值（g）；不填 = 按人标的 */
    still_motion_g?: number | null;
    /** 可选 GPU 自动寻优（默认关闭） */
    auto_tune?: {
      enabled: boolean;
      hz_list: number[];
      win_stride_list: [number, number][];
      metric: "focus_f1" | "macro_f1";
      folds?: number;
      epochs?: number;
    } | null;
    /** 端侧尺寸：限深限棵数，塞得进板子的 flash（端侧主力是 xgb） */
    edge_size?: boolean;
    /** 端侧尺寸里具体的规格：树模型的棵数/深度，cnn 的三层 filters。不填用默认 */
    edge_trees?: number | null;
    edge_depth?: number | null;
    edge_filters?: number[] | null;
    missing_strategy?: string | null;
    skip_syn?: boolean;
    /** 类别均衡：none / min / cap:N，只砍训练集 */
    balance?: string | null;
    source_hz?: number | null;
    hz?: number | null;
    clean?: boolean;
  };
  model_type: string;
  tag?: string | null;
}) => request.post<never, ModelVersion>("/model-versions/train", body);

/** 训练日志的一段。offset 是下次该从哪儿接着要——前端只管追加 text、存下 offset */
export type TrainLog = {
  job_id: number;
  status: "queued" | "running" | "done" | "failed";
  offset: number;
  size: number;
  text: string;
  /** 现在跑到哪一步了（日志里最后一行 ▶ 开头的） */
  stage: string | null;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
};

export const trainLog = (id: number, offset: number) =>
  request.get<never, TrainLog>(`/model-versions/${id}/log`, { params: { offset } });

/** 删掉这一版：算法机上的模型/预处理数据/日志 + 这边的记录。
 *  还在跑的、正在用的会被拒绝（409），原因在报错里 */
export const deleteModelVersion = (id: number) =>
  request.delete<never, { deleted: string[] }>(`/model-versions/${id}`, { timeout: 90_000 });

/** 停掉这一版的训练（整个进程组一起停）。停了之后状态是失败，就能删了 */
export const cancelModelVersion = (id: number) =>
  request.post<never, ModelVersion>(`/model-versions/${id}/cancel`, undefined, { timeout: 40_000 });

export const refreshModelVersion = (id: number) =>
  request.post<never, ModelVersion>(`/model-versions/${id}/refresh`);

/** 端侧 F1：板上那份 C 在留出集上的成绩（特征是板上的 float32 实现、叶子量化过） */
export interface EdgeMetrics {
  macro_f1: number;
  accuracy: number;
  n_windows: number;
  per_class: Record<string, { precision: number; recall: number; "f1-score": number; support?: number }>;
  flash_bytes?: number;
  split?: string;
  agree_with_sklearn?: number;
  agree_with_float?: number;
  /** cnn：量化量程用的分位数（100 = min/max） */
  quant_percentile?: number;
  footprint?: EdgeFootprint;
}

/** 端侧资源占用（导出时交叉编译量出来的） */
export interface EdgeFootprint {
  toolchain: string;
  cross_compiled: boolean;
  flash: { model: number; tables: number; runtime: number; golden: number; total_without_golden: number; total: number };
  ram: { runtime_bss: number; window_buffer: number; arena: number; post_state: number; total: number; total_without_post: number; note?: string };
  inference: { note?: string; host_us_per_window?: number; macs_per_window?: number; fft_per_window?: number; tree_compares_max?: number };
  source_bundle: { files: Record<string, number>; total: number };
  per_file: Record<"runtime" | "model" | "tables", Record<string, { text?: number; data?: number; bss?: number; error?: string }>>;
  chip?: { name: string; flash_total: number; ram_available: number; ble_baseline_flash: number; ble_baseline_ram: number; note?: string };
  /** 可选加速路线（-DTM_USE_CMSIS）同一份模型再编一遍的占用；导出时 third_party/cmsis 不在就是 null */
  accel?: {
    name: string; define: string; bit_exact: boolean; note?: string; errors?: string[];
    flash: { runtime: number; cmsis: number; linked?: boolean; total_without_golden: number; delta: number };
    ram: { runtime_bss: number; scratch: number; total_without_post: number; delta: number };
    host_us_per_window?: number; agree_with_plain?: number;
  } | null;
  measured_at?: number;
}

/** 端侧源码包下载地址（走同一个 /api/v1 前缀，浏览器直接开） */
/** 训练集统计（训练开始时算，metrics.dataset） */
export interface DatasetStats {
  window_s: number; stride_s: number; n_tasks: number; n_days: number;
  total_seconds: number; total_windows: number;
  rows: { label: string; segments: number; seconds: number; windows: number; share: number; n_tasks: number; n_days: number; short_segments: number }[];
  dropped: { label: string; segments: number; seconds: number }[];
  per_day: Record<string, number | string>[];
  hints: string[];
}

/** 训练完回放（metrics.review 是前几百条，全量走 trainReview） */
export interface ReviewRow {
  task_id: number; sample_code: string | null; day: string; kind: string;
  human: string | null; pred: string; start_ms: number; end_ms: number; seconds: number;
  conf: number; p_human: number | null; n_windows: number; votes: Record<string, number>;
  /** 疑似标错 / 段里混了别的 / 难区分 / 模型偏向另一类（老版本回放没有） */
  hint?: string;
  /** 这段来自哪份数据集（主 + 一起训练的；老版本回放没有） */
  dataset?: string;
}
/** 训练时的诊断（ml_rf.json 里）：按窗口的混淆矩阵 + 容易混的两类单独看分不分得开 */
export interface TrainDiag {
  confusion?: { labels: string[]; matrix: number[][]; top: { human: string; pred: string; n: number; frac: number }[] };
  /** 新版流程：分数据集的交叉验证结果（含混淆矩阵）；主数据集名 */
  per_dataset?: Record<string, { confusion?: { labels: string[]; matrix: number[][] }; macro_f1?: number }>;
  main_dataset?: string;
  separability?: {
    a: string; b: string; auc: number | null; verdict: string; n_train: number[]; n_eval: number[];
    top_features: { feature: string; auc: number; higher: string; mean_a: number; mean_b: number }[];
  }[];
}
export interface TrainReview {
  model_tag: string | null; job_id: number;
  n_tasks: number; n_tasks_ok: number; n_tasks_failed: number;
  n_segments: number; n_wrong: number; by_kind: Record<string, number>; by_hint?: Record<string, number>; event_labels: string[];
  confusion: { classes: string[]; matrix: number[][] };
  /** 按数据集各一份（老版本回放没有） */
  confusion_by_dataset?: Record<string, { classes: string[]; matrix: number[][] }>;
  per_class: Record<string, { segments: number; correct: number; recall: number | null; precision: number | null }>;
  rows: ReviewRow[]; n_rows_total: number; errors: string[]; note?: string;
}
/** 回放全量结果：几千段错例的大 JSON，要两跳（平台 → 算法服务），给足时间；silent 是让调用方自己说怎么回事 */
export const trainReview = (id: number) =>
  request.get<never, TrainReview>(`/model-versions/${id}/review`, { timeout: 120000, silent: true } as never);
export const rerunTrainReview = (id: number) => request.post<never, { ok: boolean }>(`/model-versions/${id}/review/rerun`);
/** 回放进度：idle / starting / running（done / total 个任务）/ done / failed / unknown（算法服务老版本） */
export interface ReviewProgress { status: "idle" | "starting" | "running" | "done" | "failed" | "unknown"; done?: number; total?: number | null;
  started_at?: number; finished_at?: number | null; error?: string | null }
export const trainReviewStatus = (id: number) => request.get<never, ReviewProgress>(`/model-versions/${id}/review/status`, { silent: true } as never);

/** 下载端侧包（zip）：要带登录 token，所以不能直接 window.open 那个地址（会 401），
 *  先用 axios 拿成 Blob 再存盘。打包在算法机上现编，要十几秒 */
export type EdgeBundleKind = "src" | "lib";
export type EdgePostParams = { min_dur_s?: number; min_conf?: number; merge_gap_s?: number };
/** kind：src 源码包；lib 编译库（保密：只有 .a + 头文件 + PC 验证工具，给外部嵌入式） */
export async function downloadEdgeBundle(
  id: number,
  filename = `edge_v${id}.zip`,
  kind: EdgeBundleKind = "src",
  postParams?: EdgePostParams,
) {
  const params: Record<string, string | number> = { kind };
  if (postParams?.min_dur_s != null && postParams.min_dur_s >= 0) params.min_dur_s = postParams.min_dur_s;
  if (postParams?.min_conf != null && postParams.min_conf >= 0) params.min_conf = postParams.min_conf;
  if (postParams?.merge_gap_s != null && postParams.merge_gap_s > 0) params.merge_gap_s = postParams.merge_gap_s;
  const blob = await request.get<never, Blob>(`/model-versions/${id}/edge-bundle`, {
    params,
    responseType: "blob",
    timeout: 300000,
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export interface EdgeBundleRecord {
  filename: string;
  kind: EdgeBundleKind;
  size_bytes: number;
  sha256: string;
  created_at: string;
  post_params?: EdgePostParams;
  note?: string;
}

export const listEdgeBundles = (id: number) =>
  request.get<never, EdgeBundleRecord[]>(`/model-versions/${id}/edge-bundles`);

export async function downloadArchivedEdgeBundle(id: number, filename: string) {
  const blob = await request.get<never, Blob>(
    `/model-versions/${id}/edge-bundles/${encodeURIComponent(filename)}`,
    { responseType: "blob", timeout: 120000 },
  );
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export const updateEdgeBundleNote = (id: number, filename: string, note: string) =>
  request.patch<never, EdgeBundleRecord>(
    `/model-versions/${id}/edge-bundles/${encodeURIComponent(filename)}`,
    { note },
  );

/** 导出到端侧：算法机转成板上那份 C、算端侧 F1、端侧服务重新加载。要几十秒到一两分钟 */
export const exportModelEdge = (id: number) =>
  request.post<never, { tag: string; spec: string; edge: EdgeMetrics; reloaded: boolean; reload_error: string | null }>(
    `/model-versions/${id}/export-edge`,
    undefined,
    { timeout: 1_900_000 }
  );

/** 体积曲线：rf 是 棵数 × 深度 的网格（剪枝不重训，紧凑编码算 flash，板上那套特征算 F1）；
 *  cnn 是 filters 预设的 int8 体积（换 filters 要重训才有 F1） */
export interface SizeCurveRow {
  trees?: number;
  depth?: number;
  nodes?: number;
  filters?: number[];
  flash_bytes: number;
  macs?: number;
  macro_f1: number | null;
  accuracy?: number;
  per_class?: Record<string, number> | null;
  current: boolean;
}
export interface SizeCurve {
  kind: "rf" | "cnn";
  rows: SizeCurveRow[];
  classes: string[];
  holdout_n?: number;
  split?: string;
  current: { trees?: number; depth?: number; filters?: number[] };
  n_channels: number;
  window: number;
  note?: string;
  computed_at?: number;
}
export const sizeCurve = (id: number, body?: { trees?: number[]; depths?: number[] }) =>
  request.post<never, SizeCurve>(`/model-versions/${id}/size-curve`, body ?? {}, { timeout: 3_700_000 });

export const setModelListed = (id: number, on: boolean) =>
  request.post<never, { id: number; listed: boolean }>(`/model-versions/${id}/listed`, undefined, { params: { on } });

export const activateModel = (id: number) =>
  request.post<never, { model_path: string; classes: string[]; hz: number }>(
    `/model-versions/${id}/activate`,
    undefined,
    { timeout: 120_000 }
  );

/** 导出训练数据（原始 CSV + 标签 + 训练参数，不含视频）：先换短期 token 并拿到大概，再用 <a href> 直接下载，
 *  几百 MB 不经 axios（Blob 会整份进浏览器内存） */
export interface DataBundleInfo {
  token: string;
  datasets: string[];
  n_csv: number;
  bytes: number;
  n_segments: number;
  missing: string[];
}
export const dataBundleInfo = (id: number) =>
  request.post<never, DataBundleInfo>(`/model-versions/${id}/data-bundle/token`, null, { timeout: 120000 });
export function downloadDataBundle(id: number, token: string) {
  const a = document.createElement("a");
  a.href = `/api/v1/model-versions/${id}/data-bundle?token=${encodeURIComponent(token)}`;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export const updateModelVersionNote = (id: number, note: string) =>
  request.patch<never, ModelVersion>(`/model-versions/${id}/note`, { note });


export interface EdgeDeliveryRecord {
  id: string;
  delivered_at: string;
  version_id: number;
  algo_job_id: number;
  model_type: string;
  kind: string;
  filename: string;
  size_bytes: number;
  status: string;
  recipient: string;
  summary: string;
  has_archive?: boolean;
}

export const listEdgeDeliveries = () =>
  request.get<never, EdgeDeliveryRecord[]>("/model-versions/edge-deliveries");

export const createEdgeDelivery = (body: {
  version_id: number;
  algo_job_id?: number;
  model_type: string;
  kind?: string;
  status: string;
  recipient?: string;
  summary: string;
}) => request.post<never, EdgeDeliveryRecord>("/model-versions/edge-deliveries", body);

export const updateEdgeDelivery = (
  id: string,
  body: { status?: string; recipient?: string; summary?: string },
) => request.patch<never, EdgeDeliveryRecord>(`/model-versions/edge-deliveries/${encodeURIComponent(id)}`, body);

export const deleteEdgeDelivery = (id: string) =>
  request.delete<never, { deleted: boolean }>(`/model-versions/edge-deliveries/${encodeURIComponent(id)}`);
