import { useEffect, useMemo, useState } from "react";
import {
  Badge,
  Button,
  Dropdown,
  Empty,
  InputNumber,
  Modal,
  Popover,
  Progress,
  Segmented,
  Slider,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  Upload,
  message,
} from "antd";
import {
  CheckOutlined,
  CloseOutlined,
  ExperimentOutlined,
  FileExcelOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import request, { errMsg } from "@/utils/request";
import { useThemeStore } from "@/stores/themeStore";

const { Text } = Typography;

export type CareEngineView = "fused" | "rule" | "context";

export interface CareCatalogItem {
  key: string;
  name: string;
  short: string;
  icon: string;
  color: string;
  tier: string;
  tier_label: string;
  cycle_days: number;
  target_samples: number;
  label_codes: string[];
  aux_codes: string[];
  is_suppressor?: boolean;
  is_pool?: boolean;
  needs_50hz?: boolean;
  record_only?: boolean;
  rule_formula: string;
  reminder_action: string;
  collect_guide: string;
}

export interface CareGapRadarItem extends CareCatalogItem {
  direct_labeled_segs: number;
  direct_labeled_sec: number;
  aux_labeled_segs: number;
  kennel_dog_days: number;
  detected_episodes: number;
  rule_hits: number;
  context_hits: number;
  confirmed_true: number;
  rejected_fp: number;
  precision_pct: number | null;
  total_gold: number;
  coverage_pct: number;
  gap_status: "critical" | "shortage" | "moderate" | "ready" | "record";
  gap_label: string;
}

export interface CareDogSummary {
  dog_key: string;
  site: string;
  dog_name: string;
  care_count: number;
  pool_count?: number;
  suppressed_swaps: number;
  suppressed_fps: number;
  disagree_count: number;
  last_care_date: string | null;
  last_care_category: string | null;
  by_category_latest: Record<string, string>;
  has_profile?: boolean;
  cycles?: Record<string, number>;
  freq_text?: Record<string, string>;
  next_due?: Record<string, string>;
  conditions?: Record<string, string>;
}

export interface CareProfileValidation {
  dog_name: string;
  dog_key: string;
  date: string;
  category: string;
  record_name: string;
  species?: string;
  status: "hit" | "partial" | "miss" | "no_data" | "record_only" | "not_dog";
  episode_id: string | null;
  detail: string;
}

export interface CareChainStep {
  stage: string;
  label: string;
  type: "pre" | "core" | "post";
}

export interface CareTopHyp {
  category: string;
  name: string;
  prob: number;
  color: string;
}

export interface CareEpisode {
  episode_id: string;
  date: string;
  site: string;
  dog_name: string;
  dog_key: string;
  start_ts: number;
  end_ts: number;
  start_hm: string;
  end_hm: string;
  duration_min: number;
  imu: string;
  anchor_seq: number;
  seqs: number[];
  chain: CareChainStep[];
  features: Record<string, unknown>;
  rule: {
    matched: boolean;
    category: string;
    rule_id: string;
    confidence: number;
    formula: string;
  };
  context: {
    category: string;
    prob: number;
    best_care_category?: string;
    best_care_prob?: number;
    top3: CareTopHyp[];
    clues: string[];
  };
  fused: {
    category: string;
    is_care: boolean;
    is_pool?: boolean;
    is_suppressor: boolean;
    is_suppressed_fp?: boolean;
    confidence: number;
    agreement: "consensus" | "disagree" | "context_only" | "low_conf";
    reminder_action: string;
  };
  kennel_gt?: {
    id: number;
    site: string;
    date: string | null;
    date_label: string;
    category: string;
    title: string;
    dogs: string[];
  } | null;
  review?: {
    verdict: "confirm" | "relabel" | "reject";
    actual_category: string;
    note: string;
    reviewer: string;
    updated_at: string;
  } | null;
}

export interface CareAnalyticsResp {
  model: string;
  ref_latest_date: string;
  catalog: CareCatalogItem[];
  gap_radar: CareGapRadarItem[];
  dogs: CareDogSummary[];
  episodes: CareEpisode[];
  total_episodes: number;
  kennel_care_logs: {
    id: number;
    site: string;
    date: string | null;
    date_label: string;
    category: string;
    title: string;
    dogs: string[];
  }[];
  summary: {
    care_candidates: number;
    interact_pool_cnt?: number;
    suppressed_collar_swaps: number;
    suppressed_context_fps: number;
    consensus_cnt: number;
    disagree_cnt: number;
    context_only_cnt: number;
    reviewed_cnt: number;
    zero_sample_categories: number;
  };
  profile_meta?: { imported_at: string | null; source: string; count: number; dogs: number; cats: number };
  profile_validation?: CareProfileValidation[];
}

interface Props {
  model: string;
  siteFilter: string;
  selectedDogKey: string;
  categoryProp: string;
  engineProp: CareEngineView;
  refreshSeq?: number;
  onSelectDog: (dogKey: string) => void;
  onChangeCategory: (cat: string) => void;
  onChangeEngine: (eng: CareEngineView) => void;
  onPreviewClip: (
    date: string,
    dogKey: string,
    opts?: { seq?: number; filterSeqs?: number[]; triStage?: boolean },
  ) => void;
  onJumpDayDog: (date: string, dogKey: string) => void;
}

const SITE_LABELS: Record<string, string> = {
  bolangwang: "佛山狗场·博朗旺",
  yingpeng: "公司影棚",
  gouchang: "深圳狗场",
};

const EXTRA_CAT_META: Record<string, { short: string; icon: string; color: string }> = {
  spontaneous_itch: { short: "自发瘙痒(非护理)", icon: "🔥", color: "#ef5350" },
  normal_daily: { short: "日常自主活动(非护理)", icon: "🐕", color: "#90a4ae" },
  none: { short: "未命中硬规则", icon: "—", color: "#8c8c8c" },
};

const SANDBOX_PRESETS = [
  {
    label: "🛁 摘圈洗澡+吹干抖毛",
    vals: {
      hour: 15,
      pre_active_min: 10,
      pre_walk_streak_min: 0,
      core_dur_min: 42,
      core_unworn_ratio: 0.96,
      core_rest_ratio: 0.04,
      core_active_ratio: 0.0,
      switch_rate_per_min: 0,
      short_bursts: 0,
      post_active_min: 7.5,
      post_scratch_cnt: 3,
      paired_takeover: false,
      charging: false,
      dog_itch_rate_h: 0.4,
    },
  },
  {
    label: "🔄 换项圈充电(防误触)",
    vals: {
      hour: 9.5,
      pre_active_min: 8,
      pre_walk_streak_min: 0,
      core_dur_min: 55,
      core_unworn_ratio: 0.98,
      core_rest_ratio: 0.02,
      core_active_ratio: 0.0,
      switch_rate_per_min: 0,
      short_bursts: 0,
      post_active_min: 4.0,
      post_scratch_cnt: 0,
      paired_takeover: true,
      charging: true,
      dog_itch_rate_h: 0.5,
    },
  },
  {
    label: "👂 滴洁耳液+松手猛甩头",
    vals: {
      hour: 14,
      pre_active_min: 6,
      pre_walk_streak_min: 0,
      core_dur_min: 2.0,
      core_unworn_ratio: 0.0,
      core_rest_ratio: 0.90,
      core_active_ratio: 0.10,
      switch_rate_per_min: 0.8,
      short_bursts: 1,
      post_active_min: 2.5,
      post_scratch_cnt: 4,
      paired_takeover: false,
      charging: false,
      dog_itch_rate_h: 0.3,
    },
  },
  {
    label: "🔥 重度皮肤病犬自发连挠(消歧)",
    vals: {
      hour: 14,
      pre_active_min: 6,
      pre_walk_streak_min: 0,
      core_dur_min: 2.0,
      core_unworn_ratio: 0.0,
      core_rest_ratio: 0.88,
      core_active_ratio: 0.12,
      switch_rate_per_min: 0.8,
      short_bursts: 1,
      post_active_min: 2.5,
      post_scratch_cnt: 4,
      paired_takeover: false,
      charging: false,
      dog_itch_rate_h: 6.8,
    },
  },
  {
    label: "🐾 外出遛狗28m+回家门口擦脚",
    vals: {
      hour: 18.5,
      pre_active_min: 25,
      pre_walk_streak_min: 28,
      core_dur_min: 2.5,
      core_unworn_ratio: 0.0,
      core_rest_ratio: 0.62,
      core_active_ratio: 0.38,
      switch_rate_per_min: 3.2,
      short_bursts: 5,
      post_active_min: 2.0,
      post_scratch_cnt: 0,
      paired_takeover: false,
      charging: false,
      dog_itch_rate_h: 0.4,
    },
  },
  {
    label: "💧 滴体外驱虫药长摘待干",
    vals: {
      hour: 11,
      pre_active_min: 9,
      pre_walk_streak_min: 0,
      core_dur_min: 135,
      core_unworn_ratio: 0.98,
      core_rest_ratio: 0.02,
      core_active_ratio: 0.0,
      switch_rate_per_min: 0,
      short_bursts: 0,
      post_active_min: 1.0,
      post_scratch_cnt: 0,
      paired_takeover: false,
      charging: false,
      dog_itch_rate_h: 0.5,
    },
  },
  {
    label: "🤝 戴圈人狗互动/疑似打理(归入挑样池)",
    vals: {
      hour: 16,
      pre_active_min: 5,
      pre_walk_streak_min: 0,
      core_dur_min: 6.5,
      core_unworn_ratio: 0.0,
      core_rest_ratio: 0.78,
      core_active_ratio: 0.22,
      switch_rate_per_min: 2.2,
      short_bursts: 11,
      post_active_min: 2.0,
      post_scratch_cnt: 0,
      paired_takeover: false,
      charging: false,
      dog_itch_rate_h: 0.3,
    },
  },
];

function daysBetween(d1: string, d2: string): number {
  const t1 = Date.parse(d1);
  const t2 = Date.parse(d2);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 0;
  return Math.max(0, Math.round((t2 - t1) / 86400000));
}

export default function CareAnalyticsPanel({
  model,
  siteFilter,
  selectedDogKey,
  categoryProp,
  engineProp,
  refreshSeq,
  onSelectDog,
  onChangeCategory,
  onChangeEngine,
  onPreviewClip,
  onJumpDayDog,
}: Props) {
  const themeMode = useThemeStore((s) => s.mode);
  const isDark = themeMode === "dark";

  const pal = useMemo(
    () =>
      isDark
        ? {
            bgCard: "rgba(255,255,255,0.028)",
            bgSub: "rgba(255,255,255,0.045)",
            bgActive: "rgba(0, 172, 193, 0.16)",
            border: "rgba(255,255,255,0.09)",
            borderActive: "#00acc1",
            textMain: "rgba(255,255,255,0.90)",
            textSub: "rgba(255,255,255,0.58)",
            textMuted: "rgba(255,255,255,0.38)",
            chainPre: "rgba(66, 165, 245, 0.16)",
            chainCore: "rgba(0, 172, 193, 0.22)",
            chainPost: "rgba(171, 71, 188, 0.18)",
          }
        : {
            bgCard: "#fafafa",
            bgSub: "#f0f3f6",
            bgActive: "rgba(0, 172, 193, 0.11)",
            border: "#e4e8ee",
            borderActive: "#00838f",
            textMain: "#1f2329",
            textSub: "#596270",
            textMuted: "#8c95a2",
            chainPre: "#e3f2fd",
            chainCore: "#e0f7fa",
            chainPost: "#f3e5f5",
          },
    [isDark],
  );

  const [loading, setLoading] = useState(false);
  const [resp, setResp] = useState<CareAnalyticsResp | null>(null);
  const [scopeFilter, setScopeFilter] = useState<"care_only" | "interact_pool" | "all" | "gt_days" | "disagree" | "consensus" | "suppressed" | "unreviewed">("care_only");
  const [savingId, setSavingId] = useState<string>("");
  const [uploadingProfile, setUploadingProfile] = useState(false);

  // 序列揣测沙盒状态
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [sbFeat, setSbFeat] = useState(SANDBOX_PRESETS[0].vals);
  const [sbLoading, setSbLoading] = useState(false);
  const [sbResult, setSbResult] = useState<{
    rule: CareEpisode["rule"];
    context: CareEpisode["context"];
    fused: CareEpisode["fused"];
    narrative: string;
  } | null>(null);

  const loadAnalytics = async (force = false) => {
    setLoading(true);
    try {
      const r = await request.get<never, CareAnalyticsResp>("/app-delivery/care-analytics", {
        params: { model, force },
      });
      setResp(r);
    } catch (e) {
      message.error(`加载日常护理识别失败：${errMsg(e)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAnalytics((refreshSeq ?? 0) > 0);
  }, [model, refreshSeq]);

  useEffect(() => {
    if (!sandboxOpen) return;
    let dead = false;
    setSbLoading(true);
    request
      .post<never, { rule: CareEpisode["rule"]; context: CareEpisode["context"]; fused: CareEpisode["fused"]; narrative: string }>(
        "/app-delivery/care-sequence-guess",
        sbFeat,
      )
      .then((r) => {
        if (!dead) setSbResult(r);
      })
      .catch(() => {})
      .finally(() => {
        if (!dead) setSbLoading(false);
      });
    return () => {
      dead = true;
    };
  }, [sandboxOpen, sbFeat]);

  const catMap = useMemo(() => {
    const m = new Map<string, CareCatalogItem>();
    for (const c of resp?.catalog || []) m.set(c.key, c);
    return m;
  }, [resp]);

  const fmtCatBadge = (catKey: string) => {
    const c = catMap.get(catKey);
    if (c) return { icon: c.icon, short: c.short, color: c.color };
    return EXTRA_CAT_META[catKey] || { icon: "•", short: catKey, color: "#8c8c8c" };
  };

  const visibleDogs = useMemo(() => {
    const list = resp?.dogs || [];
    return siteFilter && siteFilter !== "__all" ? list.filter((d) => d.site === siteFilter) : list;
  }, [resp, siteFilter]);

  const dogsBySite = useMemo(() => {
    const groups: Record<string, CareDogSummary[]> = {};
    for (const d of visibleDogs) {
      (groups[d.site] ||= []).push(d);
    }
    return Object.entries(groups);
  }, [visibleDogs]);

  const activeDogValid = useMemo(
    () => (selectedDogKey && visibleDogs.some((d) => d.dog_key === selectedDogKey) ? selectedDogKey : ""),
    [selectedDogKey, visibleDogs],
  );

  const filteredEpisodes = useMemo(() => {
    if (!resp) return [];
    return resp.episodes.filter((ep) => {
      if (siteFilter && siteFilter !== "__all" && ep.site !== siteFilter) return false;
      if (activeDogValid && ep.dog_key !== activeDogValid) return false;

      const viewCat =
        engineProp === "rule"
          ? ep.rule.category
          : engineProp === "context"
            ? ep.context.category
            : ep.review?.verdict === "relabel" && ep.review.actual_category
              ? ep.review.actual_category
              : ep.fused.category;

      if (categoryProp && categoryProp !== "all") {
        if (viewCat !== categoryProp && ep.rule.category !== categoryProp && ep.context.category !== categoryProp) {
          return false;
        }
      } else if (scopeFilter === "care_only") {
        if (engineProp === "rule") {
          if (ep.rule.category === "none" || ep.rule.category === "collar_swap" || ep.rule.category === "human_interact") return false;
        } else if (engineProp === "context") {
          if (!catMap.has(ep.context.category) || ep.context.category === "collar_swap" || ep.context.category === "human_interact") return false;
        } else {
          if (!ep.fused.is_care && !ep.review) return false;
        }
      } else if (scopeFilter === "interact_pool") {
        if (ep.fused.category !== "human_interact" && ep.rule.category !== "human_interact") return false;
      }

      if (scopeFilter === "gt_days" && !ep.kennel_gt) return false;
      if (scopeFilter === "disagree" && ep.fused.agreement !== "disagree") return false;
      if (scopeFilter === "consensus" && ep.fused.agreement !== "consensus") return false;
      if (scopeFilter === "suppressed" && !ep.fused.is_suppressor && !ep.fused.is_suppressed_fp) return false;
      if (scopeFilter === "unreviewed" && !!ep.review) return false;
      return true;
    });
  }, [resp, siteFilter, activeDogValid, categoryProp, engineProp, scopeFilter, catMap]);

  const submitReview = async (
    ep: CareEpisode,
    verdict: "confirm" | "relabel" | "reject" | "clear",
    actualCategory?: string,
  ) => {
    setSavingId(ep.episode_id);
    try {
      await request.post("/app-delivery/care-reviews", {
        episode_id: ep.episode_id,
        verdict,
        actual_category: actualCategory || (verdict === "confirm" ? ep.fused.category : ""),
      });
      message.success(
        verdict === "confirm"
          ? "已确认为真实护理序列，样本数+1"
          : verdict === "relabel"
            ? `已改判为 ${fmtCatBadge(actualCategory || "").short}`
            : verdict === "reject"
              ? "已标为非护理误判（沉淀为难负例）"
              : "已撤销核验",
      );
      await loadAnalytics(true);
    } catch (e) {
      message.error(`保存核验失败：${errMsg(e)}`);
    } finally {
      setSavingId("");
    }
  };

  const focusDogObj = useMemo(
    () => visibleDogs.find((d) => d.dog_key === activeDogValid) || visibleDogs[0] || null,
    [visibleDogs, activeDogValid],
  );

  const handleUploadProfile = async (file: File) => {
    setUploadingProfile(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const r = await request.post<never, { count: number; dogs: number; cats: number }>(
        "/app-delivery/care-profiles/import",
        fd,
        { headers: { "Content-Type": "multipart/form-data" } },
      );
      message.success(`健康档案已导入：共 ${r.count} 只宠物（${r.dogs} 犬 / ${r.cats} 猫），正在刷新个性化周期与真值核对`);
      await loadAnalytics(true);
    } catch (e) {
      message.error(`导入健康档案失败：${errMsg(e)}`);
    } finally {
      setUploadingProfile(false);
    }
    return false;
  };

  if (loading && !resp) {
    return (
      <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", minHeight: 360 }}>
        <Spin tip="正在运行双引擎扫描前后行为序列与电池摘戴轨迹..." />
      </div>
    );
  }

  if (!resp) {
    return <Empty description="暂无日常护理分析数据" />;
  }

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 8, overflow: "hidden" }}>
      {/* 顶部一行：双引擎切换 + 序列揣测沙盒 + 核心防误报/缺口指标 */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          padding: "5px 10px",
          borderRadius: 6,
          background: pal.bgCard,
          border: `1px solid ${pal.border}`,
        }}
      >
        <Space size={8} wrap align="center">
          <Text strong style={{ fontSize: 12.5 }}>识别引擎：</Text>
          <Segmented
            size="small"
            value={engineProp}
            onChange={(v) => onChangeEngine(v as CareEngineView)}
            options={[
              { label: "🔀 双引擎融合 (推荐)", value: "fused" },
              { label: "📏 方法① 前后序列规则", value: "rule" },
              { label: "🧠 方法② 序列+上下文揣测", value: "context" },
            ]}
          />
          <Button
            size="small"
            type="dashed"
            icon={<ExperimentOutlined />}
            onClick={() => setSandboxOpen(true)}
          >
            🧪 序列揣测沙盒
          </Button>
          <Popover
            trigger={["hover", "click"]}
            placement="bottomLeft"
            content={
              <div style={{ width: 460, fontSize: 12, lineHeight: 1.55 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <b>📋 宠物健康档案（真值对照 + 个性化提醒周期）</b>
                  <Upload
                    accept=".xlsx"
                    showUploadList={false}
                    beforeUpload={(file) => {
                      void handleUploadProfile(file as unknown as File);
                      return false;
                    }}
                  >
                    <Button size="small" type="primary" ghost icon={<UploadOutlined />} loading={uploadingProfile}>
                      导入管理表(.xlsx)
                    </Button>
                  </Upload>
                </div>
                {resp.profile_meta?.count ? (
                  <>
                    <div style={{ fontSize: 11, color: pal.textSub, marginBottom: 6 }}>
                      当前已接入 <b>{resp.profile_meta.count}</b> 份档案（{resp.profile_meta.dogs} 犬 / {resp.profile_meta.cats} 猫 · {resp.profile_meta.source || "宠物健康管理表"}）
                    </div>
                    <div style={{ maxHeight: 220, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
                      {(resp.profile_validation || []).filter((v) => v.species !== "cat").map((v, idx) => {
                        const badgeColor =
                          v.status === "hit"
                            ? "success"
                            : v.status === "partial"
                              ? "warning"
                              : v.status === "record_only"
                                ? "default"
                                : v.status === "no_data"
                                  ? "processing"
                                  : "error";
                        const badgeText =
                          v.status === "hit"
                            ? "✓ 已检出"
                            : v.status === "partial"
                              ? "⚡单引擎"
                              : v.status === "record_only"
                                ? "📝记录类"
                                : v.status === "no_data"
                                  ? "⏳无缓存"
                                  : "✗未检出";
                        return (
                          <div
                            key={idx}
                            style={{
                              padding: "4px 6px",
                              borderRadius: 4,
                              background: pal.bgSub,
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 6,
                              fontSize: 11.5,
                            }}
                          >
                            <span>
                              <b>{v.dog_name}</b> · {v.date} · {v.record_name}
                            </span>
                            <Space size={4}>
                              <span style={{ fontSize: 10.5, color: pal.textSub }}>{v.detail}</span>
                              <Tag color={badgeColor} style={{ margin: 0, fontSize: 10 }}>{badgeText}</Tag>
                            </Space>
                          </div>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <div style={{ color: pal.textSub, fontSize: 11.5 }}>
                    上传《宠物健康管理表.xlsx》后，自动按每只狗的真实护理频次（如眼部每天2次、梳毛每天/3天一次）个性化提醒，并自动对照洗澡/驱虫日期验证识别率。
                  </div>
                )}
              </div>
            }
          >
            <Button size="small" icon={<FileExcelOutlined />}>
              📋 健康档案{resp.profile_meta?.dogs ? ` (${resp.profile_meta.dogs}犬)` : ""}
            </Button>
          </Popover>
          <Popover
            trigger="hover"
            placement="bottomLeft"
            content={
              <div style={{ maxWidth: 460, fontSize: 12, lineHeight: 1.65 }}>
                <div><b>为什么用「方法① + 方法②」双引擎做护理识别？</b></div>
                <div>• <b>方法①（前后序列规则）</b>：纯看行为时间流 <code>[前序] → [核心段] → [后序]</code>，例如 <code>佩戴 → 日间摘圈40m → 重戴密集抖毛</code> 直接猜洗澡，透明直观，但遇到笼内踱步或高瘙痒犬自发连挠容易硬套规则误报。</div>
                <div>• <b>方法②（多维序列+上下文揣测）</b>：把前后序列时长、静动切换频次、<b>电池电压是否充电升压 ΔV</b>、<b>配对项圈是否接管</b>、<b>场地属性</b>、<b>该犬当日瘙痒基线</b>一起喂进多假设概率模型，输出 Top-3 揣测概率并自动压制“换项圈充电”与“皮肤病自发连挠”。</div>
              </div>
            }
          >
            <Tag color="cyan" style={{ margin: 0, cursor: "help" }}>双引擎原理 ⓘ</Tag>
          </Popover>
        </Space>

        <Space size={6} wrap align="center">
          <Tooltip title="仅统计4分类物理硬边界真可分的洗护候选（日间非充电摘圈洗澡/滴药 + 低痒犬保定连甩头），不含戴圈人狗互动瞎猜">
            <Tag color="processing" style={{ margin: 0 }}>
              🎯 硬边界洗护 <b>{resp.summary.care_candidates}</b>
            </Tag>
          </Tooltip>
          <Tooltip title="戴圈保定/规律微动在4分类下与摸头逗狗同构，诚实归入挑样池，供点看视频挑出真梳毛/擦脚/剪甲标50Hz真值">
            <Tag
              color="volcano"
              style={{ margin: 0, cursor: "pointer" }}
              onClick={() => {
                onChangeCategory("all");
                setScopeFilter("interact_pool");
              }}
            >
              🤝 互动挑样池 <b>{resp.summary.interact_pool_cnt ?? 0}</b>
            </Tag>
          </Tooltip>
          <Tooltip title="摘下项圈但检测到电池充电升压或备用项圈无缝接管 → 自动拦截，不误弹“洗过澡了？”">
            <Tag color="default" style={{ margin: 0 }}>
              🔄 换圈充电拦截 <b>{resp.summary.suppressed_collar_swaps}</b>
            </Tag>
          </Tooltip>
          <Tooltip title="方法①命中了序列规则，但方法②结合高瘙痒基线/笼养环境成功抑制的伪护理片段">
            <Tag color="purple" style={{ margin: 0 }}>
              🛡️ 上下文消歧防误报 <b>{resp.summary.suppressed_context_fps}</b>
            </Tag>
          </Tooltip>
          <Tooltip title="当前标注库中真值样本仍为 0 段的护理子类别数量，见下方雷达按指引补采">
            <Tag color={resp.summary.zero_sample_categories > 0 ? "error" : "success"} style={{ margin: 0 }}>
              ⚠️ 缺真值待补采 <b>{resp.summary.zero_sample_categories}</b> 类
            </Tag>
          </Tooltip>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void loadAnalytics(true)}
          />
        </Space>
      </div>

      {/* 上半区：左侧狗狗智能护理周期栏 + 右侧(13类洗护全集缺口雷达 + 个性化提醒顺延面板) */}
      <div style={{ display: "flex", gap: 8, height: 256, flexShrink: 0, minHeight: 0 }}>
        {/* 左侧狗狗列表 */}
        <div
          style={{
            width: 215,
            flexShrink: 0,
            borderRadius: 6,
            border: `1px solid ${pal.border}`,
            background: pal.bgCard,
            padding: 6,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          <div
            onClick={() => onSelectDog("")}
            style={{
              padding: "5px 8px",
              borderRadius: 5,
              cursor: "pointer",
              background: !activeDogValid ? pal.bgActive : pal.bgSub,
              border: `1px solid ${!activeDogValid ? pal.borderActive : "transparent"}`,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontSize: 12,
            }}
          >
            <span style={{ fontWeight: 600, color: pal.textMain }}>全部狗狗 ({visibleDogs.length})</span>
            <span style={{ fontSize: 11, color: pal.textSub }}>{resp.summary.care_candidates} 次护理</span>
          </div>

          {dogsBySite.map(([site, dlist]) => (
            <div key={site} style={{ display: "flex", flexDirection: "column", gap: 3, marginTop: 2 }}>
              <div style={{ fontSize: 10.5, fontWeight: 600, color: pal.textSub, padding: "1px 4px" }}>
                {SITE_LABELS[site] || site} ({dlist.length})
              </div>
              {dlist.map((d) => {
                const isSel = activeDogValid === d.dog_key;
                const lastBath = d.by_category_latest?.bath;
                const bathAgo = lastBath ? daysBetween(lastBath, resp.ref_latest_date) : null;
                const bathCycle = Math.round(d.cycles?.bath || 14);
                return (
                  <div
                    key={d.dog_key}
                    onClick={() => onSelectDog(isSel ? "" : d.dog_key)}
                    style={{
                      padding: "4px 7px",
                      borderRadius: 5,
                      cursor: "pointer",
                      background: isSel ? pal.bgActive : "transparent",
                      border: `1px solid ${isSel ? pal.borderActive : pal.border}`,
                      transition: "all 0.15s",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontWeight: 600, fontSize: 12, color: pal.textMain }}>
                        {d.dog_name}
                        {d.has_profile && (
                          <Tooltip title="已绑定《宠物健康管理表》个性化护理频次与既往记录">
                            <span style={{ fontSize: 10, color: "#00acc1", marginLeft: 3 }}>📋</span>
                          </Tooltip>
                        )}
                      </span>
                      {bathAgo !== null ? (
                        <span
                          style={{
                            fontSize: 10.5,
                            padding: "0 5px",
                            borderRadius: 4,
                            background: bathAgo < bathCycle ? "rgba(82,196,26,0.16)" : "rgba(250,173,20,0.18)",
                            color: bathAgo < bathCycle ? "#52c41a" : "#faad14",
                          }}
                        >
                          🛁 {bathAgo < bathCycle ? `${bathAgo}天前已洗·顺延` : `距洗${bathAgo}天`}
                        </span>
                      ) : (
                        <span style={{ fontSize: 10.5, color: pal.textMuted }}>无洗浴记录</span>
                      )}
                    </div>
                    <div style={{ fontSize: 10.5, color: pal.textSub, marginTop: 1, display: "flex", justifyContent: "space-between" }}>
                      <span>摘圈/甩头 {d.care_count} · 互动池 {d.pool_count ?? 0}</span>
                      <span>拦换圈 {d.suppressed_swaps}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {/* 右中：8类护理 · 识别效果与样本缺口补采雷达 (4x2 网格，点击即按类别过滤) */}
        <div
          style={{
            flex: 1.45,
            minWidth: 0,
            borderRadius: 6,
            border: `1px solid ${pal.border}`,
            background: pal.bgCard,
            padding: "6px 8px",
            display: "flex",
            flexDirection: "column",
            gap: 5,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <Space size={6}>
              <Text strong style={{ fontSize: 12.5 }}>📊 上排：序列可检边界(4类)+互动挑样池 ｜ 下排：需50Hz原始波形细项(5类，禁止序列瞎猜)</Text>
            </Space>
            {categoryProp && categoryProp !== "all" && (
              <Button size="small" type="link" style={{ padding: 0, height: 18, fontSize: 11.5 }} onClick={() => onChangeCategory("all")}>
                清除类别筛选 ✕
              </Button>
            )}
          </div>

          <div
            style={{
              flex: 1,
              display: "grid",
              gridTemplateColumns: "repeat(5, minmax(0, 1fr))",
              gridTemplateRows: "repeat(2, minmax(0, 1fr))",
              gap: 5,
              minHeight: 0,
            }}
          >
            {resp.gap_radar.filter((g) => !g.record_only && !g.is_suppressor).map((g) => {
              const active = categoryProp === g.key;
              const statusColor =
                g.gap_status === "ready"
                  ? "#52c41a"
                  : g.gap_status === "moderate"
                    ? "#faad14"
                    : "#ff4d4f";
              return (
                <Popover
                  key={g.key}
                  trigger="hover"
                  placement="bottom"
                  content={
                    <div style={{ maxWidth: 370, fontSize: 12, lineHeight: 1.6 }}>
                      <div style={{ fontWeight: 700, marginBottom: 4 }}>
                        {g.icon} {g.name} <Tag style={{ marginLeft: 4 }}>{g.tier_label}</Tag>
                      </div>
                      <div><b>📏 边界/限制说明：</b><code>{g.rule_formula}</code></div>
                      <div style={{ marginTop: 3 }}><b>🔔 智能提醒策略：</b>{g.reminder_action}</div>
                      <div style={{ marginTop: 4, padding: "4px 6px", borderRadius: 4, background: "rgba(250,173,20,0.12)" }}>
                        <b>📸 数据补采行动指南：</b>{g.collect_guide}
                      </div>
                    </div>
                  }
                >
                  <div
                    onClick={() => onChangeCategory(active ? "all" : g.key)}
                    style={{
                      padding: "5px 7px",
                      borderRadius: 6,
                      cursor: "pointer",
                      background: active ? pal.bgActive : pal.bgSub,
                      border: `${g.needs_50hz ? "1px dashed" : "1.5px solid"} ${active ? g.color : pal.border}`,
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      overflow: "hidden",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 3 }}>
                      <span style={{ fontWeight: 700, fontSize: 11.5, color: pal.textMain, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {g.icon} {g.short}
                      </span>
                      <span
                        style={{
                          fontSize: 9.5,
                          padding: "0 3px",
                          borderRadius: 3,
                          background: `${g.color}22`,
                          color: g.color,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {g.is_pool ? "挑样池" : g.needs_50hz ? "需50Hz" : `${g.cycle_days}天`}
                      </span>
                    </div>

                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                      {g.needs_50hz ? (
                        <span style={{ fontSize: 10.5, color: pal.textSub, fontWeight: 600 }}>
                          {g.total_gold > 0 ? `已确认 ${g.total_gold} 段` : "从互动池挑样"}
                        </span>
                      ) : (
                        <div>
                          <span style={{ fontSize: 15, fontWeight: 800, color: g.color }}>{g.detected_episodes}</span>
                          <span style={{ fontSize: 10, color: pal.textSub, marginLeft: 2 }}>
                            (①{g.rule_hits}/②{g.context_hits})
                          </span>
                        </div>
                      )}
                      {g.precision_pct !== null ? (
                        <span style={{ fontSize: 10.5, fontWeight: 700, color: g.precision_pct >= 75 ? "#52c41a" : "#faad14" }}>
                          准{g.precision_pct}%
                        </span>
                      ) : g.kennel_dog_days > 0 ? (
                        <span style={{ fontSize: 10, color: "#faad14" }}>📋{g.kennel_dog_days}</span>
                      ) : null}
                    </div>

                    <div>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9.5, marginBottom: 1 }}>
                        <span style={{ color: statusColor, fontWeight: 600 }}>{g.gap_label}</span>
                        <span style={{ color: pal.textMuted }}>目标{g.target_samples}</span>
                      </div>
                      <Progress
                        percent={g.coverage_pct}
                        size="small"
                        showInfo={false}
                        strokeColor={statusColor}
                        trailColor={isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)"}
                        style={{ margin: 0, lineHeight: 1 }}
                      />
                    </div>
                  </div>
                </Popover>
              );
            })}
          </div>

          {/* 底部紧凑条：3类档案打卡记录 + 1类换圈充电防误触拦截 */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 5, flexShrink: 0 }}>
            {resp.gap_radar.filter((g) => g.record_only || g.is_suppressor).map((g) => (
              <Popover
                key={g.key}
                trigger="hover"
                placement="top"
                content={
                  <div style={{ maxWidth: 340, fontSize: 12, lineHeight: 1.55 }}>
                    <div style={{ fontWeight: 700, marginBottom: 3 }}>{g.icon} {g.name} <Tag>{g.tier_label}</Tag></div>
                    <div><b>定位：</b>{g.rule_formula}</div>
                    <div style={{ marginTop: 3 }}><b>策略：</b>{g.reminder_action}</div>
                  </div>
                }
              >
                <div
                  onClick={() => g.is_suppressor && onChangeCategory(categoryProp === g.key ? "all" : g.key)}
                  style={{
                    padding: "3px 7px",
                    borderRadius: 5,
                    background: categoryProp === g.key ? pal.bgActive : pal.bgSub,
                    border: `1px dashed ${categoryProp === g.key ? g.color : pal.border}`,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontSize: 11,
                    cursor: g.is_suppressor ? "pointer" : "help",
                  }}
                >
                  <span style={{ fontWeight: 600, color: pal.textMain, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {g.icon} {g.short}
                  </span>
                  <span style={{ fontSize: 10, color: pal.textSub, whiteSpace: "nowrap" }}>
                    {g.is_suppressor ? `已拦 ${g.detected_episodes} 次` : `📝 档案${g.kennel_dog_days}条`}
                  </span>
                </div>
              </Popover>
            ))}
          </div>
        </div>

        {/* 右侧：智能护理提醒防重复引擎（直观展示“昨天刚洗过，今天绝不傻弹提醒”的产品闭环） */}
        <div
          style={{
            width: 315,
            flexShrink: 0,
            borderRadius: 6,
            border: `1px solid ${pal.border}`,
            background: pal.bgCard,
            padding: "6px 9px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            gap: 4,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <Text strong style={{ fontSize: 12.5 }}>
              🔔 个性化提醒顺延 ({focusDogObj?.dog_name || "示例"})
            </Text>
            <Tag color={focusDogObj?.has_profile ? "cyan" : "green"} style={{ margin: 0, fontSize: 10.5 }}>
              {focusDogObj?.has_profile ? "📋 档案定制周期" : "防重复催办"}
            </Tag>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, overflowY: "auto", flex: 1 }}>
            {(focusDogObj?.has_profile
              ? (["bath", "eye_care", "brush_coat", "ear_clean", "teeth_brush", "topical_deworm", "oral_med"] as const)
              : (["bath", "topical_deworm", "ear_clean", "brush_coat", "teeth_brush"] as const)
            ).map((ck) => {
              const meta = catMap.get(ck);
              if (!meta) return null;
              const customCycle = focusDogObj?.cycles?.[ck];
              const effCycle = customCycle ?? meta.cycle_days;
              const freqTxt = focusDogObj?.freq_text?.[ck];
              const lastDt = focusDogObj?.by_category_latest?.[ck] || null;
              const ago = lastDt ? daysBetween(lastDt, resp.ref_latest_date) : null;
              const remain = ago !== null ? Math.round(effCycle - ago) : null;
              return (
                <div
                  key={ck}
                  style={{
                    padding: "3px 6px",
                    borderRadius: 5,
                    background: pal.bgSub,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <div>
                    <span style={{ fontWeight: 600, color: pal.textMain }}>
                      {meta.icon} {meta.short}
                    </span>
                    <span style={{ fontSize: 10, color: customCycle ? "#00acc1" : pal.textMuted, marginLeft: 4 }}>
                      ({freqTxt || `${effCycle}天/次`})
                    </span>
                  </div>
                  {lastDt && remain !== null ? (
                    remain > 0 ? (
                      <Tooltip title={`最近感知/档案日期：${lastDt}（${ago}天前），传统固定闹钟若撞期已自动静默顺延！`}>
                        <span style={{ fontSize: 10.5, color: "#52c41a", fontWeight: 600 }}>
                          ✓ {lastDt.slice(5)}已做·剩{remain}天
                        </span>
                      </Tooltip>
                    ) : (
                      <span style={{ fontSize: 10.5, color: "#faad14", fontWeight: 600 }}>
                        ⏰ 距今{ago}天·可提醒
                      </span>
                    )
                  ) : (
                    <span style={{ fontSize: 10, color: pal.textMuted }}>待感知/打卡</span>
                  )}
                </div>
              );
            })}
          </div>

          <div
            style={{
              fontSize: 10.5,
              color: pal.textSub,
              padding: "4px 6px",
              borderRadius: 4,
              background: isDark ? "rgba(0,172,193,0.10)" : "#e0f7fa",
              lineHeight: 1.45,
            }}
          >
            💡 <b>柔性文案策略</b>：高置信(≥80%)弹轻卡<i>“刚洗过澡啦？点此顺延14天”</i>；中置信到期前改写<i>“前天是否已洗过？未洗今日可安排”</i>。
          </div>
        </div>
      </div>

      {/* 下半区：序列组合明细与一键看视频核验表格 */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          borderRadius: 6,
          border: `1px solid ${pal.border}`,
          background: pal.bgCard,
          padding: "6px 8px",
          display: "flex",
          flexDirection: "column",
          gap: 6,
          overflow: "hidden",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          <Space size={6} wrap>
            <Text strong style={{ fontSize: 12.5 }}>
              🎬 前后序列组合识别明细 ({filteredEpisodes.length} 条)
            </Text>
            <Segmented
              size="small"
              value={scopeFilter}
              onChange={(v) => setScopeFilter(v as typeof scopeFilter)}
              options={[
                { label: `🎯 硬边界洗护 (${resp.summary.care_candidates})`, value: "care_only" },
                { label: `🤝 人狗互动挑样池 (${resp.summary.interact_pool_cnt ?? 0})`, value: "interact_pool" },
                { label: "📋 台账/档案日", value: "gt_days" },
                { label: `⚡ 双引擎分歧 (${resp.summary.disagree_cnt})`, value: "disagree" },
                { label: "🛡️ 已拦换圈/误报", value: "suppressed" },
                { label: "待核验", value: "unreviewed" },
                { label: "全部", value: "all" },
              ]}
            />
          </Space>
          <span style={{ fontSize: 11, color: pal.textSub }}>
            已人工核验 <b>{resp.summary.reviewed_cnt}</b> 条 · 点「▶ 看视频」直接打开监控+IMU三段联看核实该时段真实行为
          </span>
        </div>

        <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
          <Table<CareEpisode>
            rowKey="episode_id"
            size="small"
            dataSource={filteredEpisodes}
            pagination={{ pageSize: 12, size: "small", showSizeChanger: false }}
            columns={[
              {
                title: "日期 / 时段 / 犬只",
                key: "time_dog",
                width: 175,
                render: (_, ep) => (
                  <div style={{ lineHeight: 1.35 }}>
                    <div>
                      <span style={{ fontWeight: 700, fontSize: 12 }}>{ep.date.slice(5)}</span>{" "}
                      <span style={{ fontSize: 11.5, color: pal.textSub }}>
                        {ep.start_hm}~{ep.end_hm}
                      </span>{" "}
                      <span style={{ fontSize: 10.5, color: pal.textMuted }}>({ep.duration_min}m)</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 2, flexWrap: "wrap" }}>
                      <a
                        onClick={() => onJumpDayDog(ep.date, ep.dog_key)}
                        style={{ fontWeight: 600, fontSize: 11.5 }}
                      >
                        {ep.site === "yingpeng" ? "影棚" : ep.site === "gouchang" ? "深圳狗场" : "博朗旺"}·{ep.dog_name}
                      </a>
                      {ep.kennel_gt && (
                        <Tooltip title={`狗场护理台账登记：${ep.kennel_gt.date_label} ${ep.kennel_gt.title}`}>
                          <Tag color="gold" style={{ margin: 0, fontSize: 10, lineHeight: "15px", padding: "0 4px" }}>
                            📋台账:{ep.kennel_gt.category}
                          </Tag>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                ),
              },
              {
                title: "前后序列组合积木 ([前序] → [核心时间段] → [后序])",
                key: "chain",
                render: (_, ep) => (
                  <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                    {ep.chain.map((st, idx) => {
                      const bg = st.type === "pre" ? pal.chainPre : st.type === "core" ? pal.chainCore : pal.chainPost;
                      return (
                        <span key={idx} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <span
                            style={{
                              padding: "2px 6px",
                              borderRadius: 4,
                              background: bg,
                              border: `1px solid ${pal.border}`,
                              fontSize: 11,
                              lineHeight: 1.35,
                            }}
                          >
                            <b style={{ color: pal.textSub, marginRight: 3 }}>{st.stage}:</b>
                            <span style={{ color: pal.textMain }}>{st.label}</span>
                          </span>
                          {idx < ep.chain.length - 1 && <span style={{ color: pal.textMuted, fontSize: 11 }}>→</span>}
                        </span>
                      );
                    })}
                  </div>
                ),
              },
              {
                title: "方法① 序列规则",
                key: "rule",
                width: 138,
                render: (_, ep) => {
                  const b = fmtCatBadge(ep.rule.category);
                  return (
                    <Tooltip title={ep.rule.formula}>
                      <div style={{ cursor: "help" }}>
                        <Tag
                          style={{
                            margin: 0,
                            borderColor: b.color,
                            color: b.color,
                            background: `${b.color}15`,
                            fontSize: 11,
                          }}
                        >
                          {b.icon} {b.short}
                        </Tag>
                        {ep.rule.matched && (
                          <div style={{ fontSize: 10, color: pal.textMuted, marginTop: 1 }}>
                            规则置信 {ep.rule.confidence}%
                          </div>
                        )}
                      </div>
                    </Tooltip>
                  );
                },
              },
              {
                title: "方法② 上下文揣测 (Top-2)",
                key: "context",
                width: 195,
                render: (_, ep) => {
                  const t1 = ep.context.top3[0];
                  const t2 = ep.context.top3[1];
                  return (
                    <Popover
                      trigger="hover"
                      placement="left"
                      content={
                        <div style={{ maxWidth: 340, fontSize: 12, lineHeight: 1.6 }}>
                          <div style={{ fontWeight: 700, marginBottom: 4 }}>🧠 方法② 序列+上下文揣测分布：</div>
                          {ep.context.top3.map((h) => (
                            <div key={h.category} style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                              <span>{h.name}</span>
                              <b style={{ color: h.color }}>{h.prob}%</b>
                            </div>
                          ))}
                          <div style={{ marginTop: 6, borderTop: `1px solid ${pal.border}`, paddingTop: 4 }}>
                            <b>推理依据：</b>
                            {ep.context.clues.map((cl, i) => (
                              <div key={i} style={{ fontSize: 11.5 }}>• {cl}</div>
                            ))}
                          </div>
                        </div>
                      }
                    >
                      <div style={{ cursor: "help", lineHeight: 1.35 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                          <span style={{ fontWeight: 700, fontSize: 11.5, color: t1?.color || pal.textMain }}>
                            {t1?.name} {t1?.prob}%
                          </span>
                          {ep.fused.agreement === "disagree" && (
                            <Tag color="warning" style={{ margin: 0, fontSize: 9.5, padding: "0 3px", lineHeight: "14px" }}>
                              ⚡分歧
                            </Tag>
                          )}
                        </div>
                        {t2 && (
                          <div style={{ fontSize: 10, color: pal.textMuted }}>
                            次选: {t2.name} {t2.prob}%
                          </div>
                        )}
                      </div>
                    </Popover>
                  );
                },
              },
              {
                title: "视频核验 & 真值沉淀",
                key: "actions",
                width: 225,
                render: (_, ep) => {
                  const rv = ep.review;
                  const relabelItems = (resp.catalog || []).map((c) => ({
                    key: c.key,
                    label: `${c.icon} 改判为：${c.short}`,
                    onClick: () => void submitReview(ep, "relabel", c.key),
                  }));
                  return (
                    <Space size={4} wrap>
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<PlayCircleOutlined />}
                        onClick={() =>
                          onPreviewClip(ep.date, ep.dog_key, {
                            seq: ep.anchor_seq,
                            filterSeqs: ep.seqs,
                            triStage: true,
                          })
                        }
                      >
                        看视频
                      </Button>
                      {rv ? (
                        <Tooltip title={`${rv.reviewer} 于 ${rv.updated_at} 标记 · 点此撤销`}>
                          <Tag
                            color={rv.verdict === "confirm" ? "success" : rv.verdict === "relabel" ? "processing" : "error"}
                            style={{ margin: 0, cursor: "pointer" }}
                            onClick={() => void submitReview(ep, "clear")}
                          >
                            {rv.verdict === "confirm"
                              ? "✓ 已确认"
                              : rv.verdict === "relabel"
                                ? `✓ 改:${fmtCatBadge(rv.actual_category).short}`
                                : "✗ 误判"}
                          </Tag>
                        </Tooltip>
                      ) : (
                        <>
                          <Tooltip title="确认该序列确实为对应护理行为（计入真值样本）">
                            <Button
                              size="small"
                              loading={savingId === ep.episode_id}
                              icon={<CheckOutlined />}
                              style={{ color: "#52c41a", borderColor: "#52c41a" }}
                              onClick={() => void submitReview(ep, "confirm")}
                            />
                          </Tooltip>
                          <Dropdown menu={{ items: relabelItems }} trigger={["click"]}>
                            <Button size="small" style={{ fontSize: 11, padding: "0 5px" }}>
                              改判▾
                            </Button>
                          </Dropdown>
                          <Tooltip title="非护理行为（标为日常难负例）">
                            <Button
                              size="small"
                              danger
                              loading={savingId === ep.episode_id}
                              icon={<CloseOutlined />}
                              onClick={() => void submitReview(ep, "reject")}
                            />
                          </Tooltip>
                        </>
                      )}
                    </Space>
                  );
                },
              },
            ]}
          />
        </div>
      </div>

      {/* 🧪 序列揣测交互沙盒 Modal */}
      <Modal
        title="🧪 日常护理 · 前后序列组合与上下文揣测沙盒"
        open={sandboxOpen}
        onCancel={() => setSandboxOpen(false)}
        footer={null}
        width={760}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div>
            <div style={{ fontSize: 12, color: pal.textSub, marginBottom: 5 }}>
              一键载入典型前后序列场景（或拖动下方参数，实时看 <b>方法① 规则</b> 与 <b>方法② 上下文揣测</b> 如何响应）：
            </div>
            <Space size={[6, 6]} wrap>
              {SANDBOX_PRESETS.map((p) => (
                <Button key={p.label} size="small" onClick={() => setSbFeat({ ...p.vals })}>
                  {p.label}
                </Button>
              ))}
            </Space>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 10,
              padding: 10,
              borderRadius: 6,
              background: pal.bgSub,
              fontSize: 12,
            }}
          >
            <div>
              <div>发生时刻 (小时 0~23): <b>{sbFeat.hour}:00</b></div>
              <Slider min={0} max={23.5} step={0.5} value={sbFeat.hour} onChange={(v) => setSbFeat((o) => ({ ...o, hour: v }))} />
              <div>前序连续行走时长 (分钟): <b>{sbFeat.pre_walk_streak_min}m</b></div>
              <Slider min={0} max={60} step={1} value={sbFeat.pre_walk_streak_min} onChange={(v) => setSbFeat((o) => ({ ...o, pre_walk_streak_min: v }))} />
              <div>核心段持续时长 (分钟): <b>{sbFeat.core_dur_min}m</b></div>
              <Slider min={0.3} max={200} step={0.2} value={sbFeat.core_dur_min} onChange={(v) => setSbFeat((o) => ({ ...o, core_dur_min: v }))} />
              <div>核心段未佩戴占比 (摘下项圈=100%): <b>{Math.round(sbFeat.core_unworn_ratio * 100)}%</b></div>
              <Slider
                min={0}
                max={1}
                step={0.05}
                value={sbFeat.core_unworn_ratio}
                onChange={(v) =>
                  setSbFeat((o) => ({
                    ...o,
                    core_unworn_ratio: v,
                    core_rest_ratio: Number(Math.max(0, 1 - v - 0.1).toFixed(2)),
                  }))
                }
              />
            </div>

            <div>
              <div>核心段动静切换频次 (次/分): <b>{sbFeat.switch_rate_per_min}</b> & 短微振段数: <InputNumber size="small" min={0} max={30} value={sbFeat.short_bursts} onChange={(v) => setSbFeat((o) => ({ ...o, short_bursts: Number(v || 0) }))} style={{ width: 56 }} /></div>
              <Slider min={0} max={6} step={0.2} value={sbFeat.switch_rate_per_min} onChange={(v) => setSbFeat((o) => ({ ...o, switch_rate_per_min: v }))} />
              <div>后序20m活跃时长: <b>{sbFeat.post_active_min}m</b> & 紧接甩头/抓挠次数: <InputNumber size="small" min={0} max={20} value={sbFeat.post_scratch_cnt} onChange={(v) => setSbFeat((o) => ({ ...o, post_scratch_cnt: Number(v || 0) }))} style={{ width: 56 }} /></div>
              <Slider min={0} max={20} step={0.5} value={sbFeat.post_active_min} onChange={(v) => setSbFeat((o) => ({ ...o, post_active_min: v }))} />
              <div>该犬日常瘙痒基线 (次/h，用于消歧真痒 vs 清耳): <b>{sbFeat.dog_itch_rate_h} 次/h</b></div>
              <Slider min={0} max={10} step={0.2} value={sbFeat.dog_itch_rate_h} onChange={(v) => setSbFeat((o) => ({ ...o, dog_itch_rate_h: v }))} />
              <Space size={14} style={{ marginTop: 4 }}>
                <span>
                  ⚡ 电池充电升压:{" "}
                  <Switch size="small" checked={!!sbFeat.charging} onChange={(ck) => setSbFeat((o) => ({ ...o, charging: ck }))} />
                </span>
                <span>
                  🔄 备用圈接管:{" "}
                  <Switch size="small" checked={sbFeat.paired_takeover} onChange={(ck) => setSbFeat((o) => ({ ...o, paired_takeover: ck }))} />
                </span>
              </Space>
            </div>
          </div>

          <Spin spinning={sbLoading}>
            {sbResult && (
              <div style={{ padding: 10, borderRadius: 6, border: `1px solid ${pal.border}`, display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <Badge status="processing" text={<b>📏 方法① 前后序列规则输出：</b>} />{" "}
                    <Tag color="cyan">{fmtCatBadge(sbResult.rule.category).icon} {fmtCatBadge(sbResult.rule.category).short}</Tag>
                    <div style={{ fontSize: 11.5, color: pal.textSub, marginTop: 2 }}>{sbResult.rule.formula}</div>
                  </div>
                  <div style={{ minWidth: 260 }}>
                    <Badge status="success" text={<b>🧠 方法② 上下文揣测 Top-3 概率：</b>} />
                    <div style={{ display: "flex", gap: 6, marginTop: 4, flexWrap: "wrap" }}>
                      {sbResult.context.top3.map((h) => (
                        <Tag key={h.category} style={{ borderColor: h.color, color: h.color, fontWeight: 600 }}>
                          {h.name}: {h.prob}%
                        </Tag>
                      ))}
                    </div>
                  </div>
                </div>
                <div style={{ fontSize: 12, padding: "6px 8px", borderRadius: 4, background: pal.bgSub, lineHeight: 1.6 }}>
                  <b>🤖 综合序列揣测结论：</b>{sbResult.narrative}
                </div>
              </div>
            )}
          </Spin>
        </div>
      </Modal>
    </div>
  );
}
