import request from "@/utils/request";

export interface SkinPoolFeatures {
  scratch_per_h: number;
  dur_sec_per_h: number;
  max_dur_sec: number;
  cluster_per_h: number;
  night_ratio: number;
  zn_rate: number;
  rel_count_ratio: number;
  persistence_bridged: number;
  wear_ratio: number;
}

export interface SkinPoolRow {
  key: string;
  date: string;
  imu: string;
  dog_name: string;
  dog_size?: string;
  dog_breed?: string;
  dog_site?: string;
  intake_skin_level?: string;
  intake_skin_note?: string;
  source: string;
  ai_mode: string;
  wear_hours: number;
  missing_hours: number;
  quality_tier: "green" | "yellow" | "red";
  event_count: number;
  rest_interrupted_count?: number;
  duration_min: number;
  pm_c_value: number | null;
  pm_c_tier: string;
  proxy_tier: string;
  vet_grade: string | null;
  green_base_rate: number;
  in_test_set: boolean;
  features: SkinPoolFeatures;
}

export interface SkinPoolDog {
  imu: string;
  dog_name: string;
  dog_size?: string;
  dog_breed?: string;
  dog_site?: string;
  intake_skin_level?: string;
  n_days: number;
  in_test: boolean;
}

export interface SkinPoolResp {
  summary: {
    total_rows: number;
    unique_dogs: number;
    green_days: number;
    yellow_days: number;
    red_days: number;
    vet_labeled_days: number;
    test_locked_dogs: number;
    tier_counts_proxy: Record<string, number>;
    tier_counts_vet: Record<string, number>;
    all_dogs: SkinPoolDog[];
  };
  rows: SkinPoolRow[];
  feature_names: { key: string; label: string }[];
}

export interface SkinSuiteMetrics {
  n: number;
  accuracy: number;
  macro_f1: number;
  s2_recall: number | null;
  s0_fp_rate: number | null;
  confusion_matrix: number[][];
  label_type?: "vet" | "human";
}

export interface SkinSuiteModel {
  id: string;
  name: string;
  input_mode: string;
  label_source: string;
  quality_filter: string;
  upstream_source: string;
  algo: string;
  n_samples: number;
  n_dogs: number;
  n_vet_samples: number;
  cv_method: string;
  cv_metrics: SkinSuiteMetrics | null;
  feature_importances: { key: string; label: string; importance: number }[];
  note: string;
  active: boolean;
  created_at: string;
}

export interface SkinSuiteTestSet {
  id: string;
  name: string;
  dog_imus: string[];
  is_healthy_control: boolean;
  note: string;
  created_at: string;
}

export interface SkinSuiteEvalReport {
  model_id: string;
  name: string;
  algo: string;
  note: string;
  n_total: number;
  n_valid: number;
  n_skipped_disconnect: number;
  n_insufficient_data: number;
  alert_rate_pct: number;
  s2_rate_pct: number;
  jitter_rate_pct: number;
  pm_agree_pct: number;
  healthy_fp_days: number | null;
  disconnect_consistency_pct: number | null;
  gt_metrics: SkinSuiteMetrics | null;
}

export interface SkinSuiteDisagreement {
  date: string;
  imu: string;
  dog_name: string;
  wear_hours: number;
  missing_hours: number;
  quality_tier: "green" | "yellow" | "red";
  event_count: number;
  scratch_dur_sec?: number;
  rest_interrupted_count?: number;
  scratch_per_h: number;
  rel_count_ratio: number;
  pm_tier: string;
  ml_tier: string;
  ml_proba: number[] | null;
  reason_summary?: string;
  reasons?: string[];
  vet_grade: string | null;
}

export interface SkinSuiteTimelineDay {
  date: string;
  wear_hours: number;
  missing_hours: number;
  quality_tier: "green" | "yellow" | "red";
  event_count: number;
  scratch_dur_sec?: number;
  rest_interrupted_count?: number;
  scratch_per_h: number;
  rel_count_ratio: number;
  vet_grade: string | null;
  preds: Record<string, string>;
}

export interface SkinSuiteTimelineDog {
  imu: string;
  dog_name: string;
  days: SkinSuiteTimelineDay[];
}

export interface SkinSuiteEvalResp {
  test_set: SkinSuiteTestSet | null;
  source: string;
  disconnect_drop_pct: number;
  upstream_noise_pct: number;
  n_rows: number;
  n_dogs: number;
  reports: SkinSuiteEvalReport[];
  disagreements: SkinSuiteDisagreement[];
  timelines: SkinSuiteTimelineDog[];
}

export interface UpstreamBehaviorModel {
  spec: string;
  group: "server" | "edge";
  tag: string;
  label: string;
}

export interface BehaviorSnapshot {
  id: string;
  name: string;
  behavior_spec: string;
  date_from: string;
  date_to: string;
  status: "running" | "done" | "failed";
  total_samples: number;
  done_samples: number;
  ok_samples: number;
  n_rows: number;
  n_dogs: number;
  error: string;
  created_at: string;
  finished_at: string | null;
  latest_data_date?: string | null;
  pending_days?: number;
  pending_from?: string | null;
  pending_to?: string | null;
  pending_samples?: number;
  extending?: boolean;
  ext_from?: string | null;
  ext_to?: string | null;
}

export const skinSuitePool = (source: string = "ai") =>
  request.get<unknown, SkinPoolResp>("/skin/suite/pool", { params: { source } });

export const skinSuiteUpstreamModels = () =>
  request.get<unknown, UpstreamBehaviorModel[]>("/skin/suite/upstream-models");

export const skinSuiteListSnapshots = () =>
  request.get<unknown, BehaviorSnapshot[]>("/skin/suite/snapshots");

export const skinSuiteCreateSnapshot = (body: {
  name: string;
  behavior_spec: string;
  date_from: string;
  date_to: string;
}) => request.post<unknown, BehaviorSnapshot>("/skin/suite/snapshots", body);

export const skinSuiteExtendSnapshot = (snapId: string, dateTo?: string) =>
  request.post<unknown, BehaviorSnapshot>(`/skin/suite/snapshots/${snapId}/extend`, dateTo ? { date_to: dateTo } : {});

export const skinSuiteDeleteSnapshot = (snapId: string) =>
  request.delete<unknown, { deleted: string }>(`/skin/suite/snapshots/${snapId}`);

export const skinSuiteListModels = () =>
  request.get<unknown, SkinSuiteModel[]>("/skin/suite/models");

export const skinSuiteTrain = (body: {
  name?: string;
  source?: string;
  input_mode?: string;
  label_source?: string;
  quality_filter?: string;
  algo?: string;
  note?: string;
}) => request.post<unknown, SkinSuiteModel>("/skin/suite/train", body);

export const skinSuiteUpdateNote = (modelId: string, note: string) =>
  request.patch<unknown, SkinSuiteModel>(`/skin/suite/models/${modelId}/note`, { note });

export const skinSuiteActivate = (modelId: string) =>
  request.post<unknown, SkinSuiteModel>(`/skin/suite/models/${modelId}/activate`);

export const skinSuiteDeleteModel = (modelId: string) =>
  request.delete<unknown, { deleted: string }>(`/skin/suite/models/${modelId}`);

export const skinSuiteListTestSets = () =>
  request.get<unknown, SkinSuiteTestSet[]>("/skin/suite/test-sets");

export const skinSuiteCreateTestSet = (body: {
  name: string;
  dog_imus: string[];
  is_healthy_control: boolean;
  note: string;
}) => request.post<unknown, SkinSuiteTestSet>("/skin/suite/test-sets", body);

export const skinSuiteDeleteTestSet = (setId: string) =>
  request.delete<unknown, { deleted: string }>(`/skin/suite/test-sets/${setId}`);

export interface SkinFeatureContrib {
  key: string;
  label: string;
  value_str: string;
  direction: "up" | "down";
  pct: number;
}

export interface SkinDailyResultRow {
  key: string;
  date: string;
  dog_name: string;
  imu: string;
  dog_size?: string;
  dog_breed?: string;
  dog_site?: string;
  intake_skin_level?: string;
  intake_skin_note?: string;
  wear_hours: number;
  missing_hours: number;
  quality_tier: "green" | "yellow" | "red";
  event_count: number;
  scratch_dur_sec?: number;
  rest_interrupted_count?: number;
  scratch_per_h: number;
  ema3_scratch_per_h: number;
  rel_count_ratio: number;
  pm_tier: string;
  ml_tier: string;
  ml_proba: number[] | null;
  reason_summary?: string;
  reasons?: string[];
  top_features?: SkinFeatureContrib[];
  lifecycle_stage?: string;
  valid_days_30d?: number;
  vet_grade: string | null;
  human_tier: string | null;
  m2_acc?: number | null;
  m30_acc?: number | null;
  m60_acc?: number | null;
}

export interface SkinDailyResultsResp {
  source: string;
  model: SkinSuiteModel | null;
  anti_jitter: boolean;
  total_rows: number;
  n_dogs: number;
  dogs: string[];
  tier_counts: Record<string, number>;
  rows: SkinDailyResultRow[];
}

export const skinSuiteDailyResults = (params: {
  source?: string;
  model_id?: string;
  anti_jitter?: boolean;
}) => request.get<unknown, SkinDailyResultsResp>("/skin/suite/daily-results", { params });

export const skinSuiteEvaluate = (body: {
  model_ids: string[];
  source: string;
  test_set_id?: string | null;
  disconnect_drop_pct: number;
  upstream_noise_pct: number;
  anti_jitter?: boolean;
}) => request.post<unknown, SkinSuiteEvalResp>("/skin/suite/evaluate", body);

export interface SkinDayScratchSeg {
  start_sec: number;
  end_sec: number;
  duration_sec: number;
  source_type: string;
  confidence: number | null;
  ai_confirmed: boolean;
  uncertain: boolean;
}

export interface SkinDayScratchTask {
  sample_id: number;
  task_id: number | null;
  status: string;
  sample_code: string;
  imu: string;
  time_str: string;
  video_duration_sec: number;
  has_video: boolean;
  video_file_id: number | null;
  scratch_count: number;
  confirmed_count: number;
  segments: SkinDayScratchSeg[];
  model_segments?: SkinDayScratchSeg[];
  db_segments?: SkinDayScratchSeg[];
}

export const skinSuiteMediaToken = (fileId: number) =>
  request.post<unknown, { token: string }>(`/media/${fileId}/token`);

export interface SkinDayScratchesResp {
  dog_name: string;
  date: string;
  source?: string;
  model_spec?: string;
  model_label?: string;
  total_tasks: number;
  total_segments: number;
  total_model_segments?: number;
  total_db_segments?: number;
  tasks: SkinDayScratchTask[];
}

export const skinSuiteDayScratches = (dog_name: string, date: string, source?: string) =>
  request.get<unknown, SkinDayScratchesResp>("/skin/suite/day-scratches", {
    params: source ? { dog_name, date, source } : { dog_name, date },
    timeout: 60000,
  });

export interface SkinHourlyBucket {
  hour: number;
  label: string;
  scratch_count: number;
  scratch_dur_sec: number;
  wear_min: number;
  rest_min: number;
  active_min: number;
  notworn_min: number;
  n_samples: number;
  has_data: boolean;
}

export interface SkinPeriodBucket {
  key: string;
  label: string;
  scratch_count: number;
  scratch_dur_sec: number;
  wear_hours: number;
  rate: number;
  share_pct: number;
}

export interface SkinDayHourlyResp {
  dog_name: string;
  date: string;
  total_scratch_count: number;
  total_scratch_dur_sec: number;
  total_wear_hours: number;
  hourly: SkinHourlyBucket[];
  periods: SkinPeriodBucket[];
}

export const skinSuiteDayHourly = (dog_name: string, date: string) =>
  request.get<unknown, SkinDayHourlyResp>("/skin/suite/day-hourly", { params: { dog_name, date } });

export type CareEventCategory = "med_bath" | "medicine" | "deworm" | "bath" | "hospital" | "other";

export interface SkinCareEvent {
  id: string;
  date: string;
  category: CareEventCategory;
  title: string;
  scope_type: "site" | "dog";
  site: string;
  dogs: string[];
  note: string;
  created_at: string;
}

export const skinSuiteListCareEvents = () =>
  request.get<unknown, SkinCareEvent[]>("/skin/suite/care-events");

export const skinSuiteCreateCareEvent = (body: {
  date: string;
  category: CareEventCategory;
  title: string;
  scope_type: "site" | "dog";
  site?: string;
  dogs?: string[];
  note?: string;
}) => request.post<unknown, SkinCareEvent>("/skin/suite/care-events", body);

export const skinSuiteDeleteCareEvent = (eventId: string) =>
  request.delete<unknown, { deleted: string }>(`/skin/suite/care-events/${eventId}`);

export interface SkinPublishedReport {
  report_id: string;
  title: string;
  summary: string;
  url: string;
  created_by: string;
  created_at: string;
  size: number;
}

export const skinSuiteListReports = () =>
  request.get<unknown, SkinPublishedReport[]>("/skin/suite/reports");

export const skinSuitePublishReport = (body: { title: string; html: string; summary?: string }) =>
  request.post<unknown, SkinPublishedReport>("/skin/suite/reports", body);

export const skinSuiteDeleteReport = (reportId: string) =>
  request.delete<unknown, { deleted: string }>(`/skin/suite/reports/${reportId}`);
