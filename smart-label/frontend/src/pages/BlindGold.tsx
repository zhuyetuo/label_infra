import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert, Button, Card, Empty, Modal, Popconfirm, Segmented, Space, Table, Tag, Tooltip, Typography, message, theme,
} from "antd";
import {
  ArrowLeftOutlined, BarChartOutlined, CheckCircleOutlined, DeleteOutlined,
  LeftOutlined, PlayCircleOutlined, ReloadOutlined, RightOutlined,
} from "@ant-design/icons";
import { useNavigate, useSearchParams } from "react-router-dom";
import request from "@/utils/request";
import BlindImuTimeline, { type BlindAiHint, type BlindRawWave } from "@/components/BlindImuTimeline";

const { Text } = Typography;

interface BlindSegment {
  id: string;
  start_s: number;
  end_s: number;
  note?: string;
}

interface BlindSlot {
  id: string;
  date: string;
  site: string;
  dog_name: string;
  size: string;
  hour: number;
  completed: boolean;
  completed_by?: string | null;
  completed_at?: string | null;
  segments: BlindSegment[];
}

interface SlotVideo {
  filename: string;
  url: string;
  raw_cam: string;
  real_cam: string;
  real_cam_num: number | null;
  start_ts: number;
  is_preferred: boolean;
  label?: string;
}

interface ImuEnvelope {
  has_data: boolean;
  imu_nums: number[];
  chosen_imu?: string;
  filename?: string | null;
  energy: number[];
  active_ranges?: [number, number][];
  active_total_s?: number;
}

interface EvalRow {
  model: string;
  label: string;
  slots_covered: number;
  pred_total: number;
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

const SITE_ZH: Record<string, string> = {
  bolangwang: "佛山狗场-博朗旺",
  yingpeng: "公司影棚",
};

const fmtSec = (s: number, withDec = false) => {
  const val = Math.max(0, s);
  const sec = Math.floor(val);
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  const base = `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  if (!withDec) return base;
  return `${base}.${Math.floor((val - sec) * 10)}`;
};

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export default function BlindGold() {
  const { token } = theme.useToken();
  const nav = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const autoOpenedRef = useRef<string | null>(null);

  const [slots, setSlots] = useState<BlindSlot[]>([]);
  const [summary, setSummary] = useState({ total: 0, completed: 0, pending: 0, segments_total: 0 });
  const [loading, setLoading] = useState(false);
  const [month, setMonth] = useState(() => searchParams.get("month") || "2026-12");
  const [selectedDate, setSelectedDate] = useState<string>(() => searchParams.get("date") || "");
  const [sampling, setSampling] = useState(false);

  // 盲标播放器弹窗
  const [openSlot, setOpenSlot] = useState<BlindSlot | null>(null);
  const [videos, setVideos] = useState<SlotVideo[]>([]);
  const [activeVidIdx, setActiveVidIdx] = useState(0);
  const [vidLoading, setVidLoading] = useState(false);
  const [imuEnv, setImuEnv] = useState<ImuEnvelope | null>(null);
  const [rawMode, setRawMode] = useState<"3ax" | "6ax" | "energy">("3ax");
  const [rawWave, setRawWave] = useState<BlindRawWave | null>(null);
  const [showActive, setShowActive] = useState<boolean>(true);
  const [showAiHints, setShowAiHints] = useState<boolean>(false);
  const [aiHints, setAiHints] = useState<BlindAiHint[]>([]);
  const [aiHintsLoading, setAiHintsLoading] = useState<boolean>(false);
  const [draftSegs, setDraftSegs] = useState<BlindSegment[]>([]);
  const draftSegsRef = useRef<BlindSegment[]>([]);
  useEffect(() => { draftSegsRef.current = draftSegs; }, [draftSegs]);
  const [activeSegId, setActiveSegId] = useState<string | null>(null);
  const [markStart, setMarkStart] = useState<number | null>(null);
  const [speed, setSpeed] = useState<number>(4);
  const [zoomSpan, setZoomSpan] = useState<number>(60);
  const [zoomStart, setZoomStart] = useState<number>(0);
  const [duration, setDuration] = useState<number>(3600);
  const [curTime, setCurTime] = useState<number>(0);
  const [saving, setSaving] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scrubbingRef = useRef<boolean>(false);
  const lastVideoSeekRef = useRef<number>(0);

  const loadSlotAiHints = useCallback(async (slotId: string, vidStartTs?: number) => {
    setAiHintsLoading(true);
    try {
      const qs = vidStartTs ? `?video_start_ts=${vidStartTs}` : "";
      const r = await request.get<never, { hints: BlindAiHint[]; total: number }>(`/blind-gold/slots/${encodeURIComponent(slotId)}/ai-hints${qs}`);
      setAiHints(r.hints || []);
    } catch {
      setAiHints([]);
    } finally {
      setAiHintsLoading(false);
    }
  }, []);

  const loadSlotImu = useCallback(async (slotId: string, vidStartTs?: number) => {
    const qs = vidStartTs ? `?video_start_ts=${vidStartTs}` : "";
    try {
      const r = await request.get<never, ImuEnvelope>(`/blind-gold/slots/${encodeURIComponent(slotId)}/imu${qs}`);
      setImuEnv(r);
    } catch {
      setImuEnv(null);
    }
    try {
      const rw = await request.get<never, BlindRawWave & { has_data: boolean }>(`/blind-gold/slots/${encodeURIComponent(slotId)}/imu-full${qs}`);
      if (rw.has_data) setRawWave(rw);
    } catch { /* ignore */ }
  }, []);

  const seekTo = useCallback((t: number, recenter = false, isDrag = false) => {
    const clamped = Math.min(duration, Math.max(0, t));
    setCurTime(clamped);
    if (isDrag) {
      scrubbingRef.current = true;
      const now = performance.now();
      if (videoRef.current && now - lastVideoSeekRef.current >= 100) {
        lastVideoSeekRef.current = now;
        videoRef.current.currentTime = clamped;
      }
    } else {
      scrubbingRef.current = false;
      if (videoRef.current) videoRef.current.currentTime = clamped;
    }
    if (recenter) {
      setZoomStart(Math.max(0, Math.min(Math.max(0, duration - zoomSpan), clamped - zoomSpan / 2)));
    }
  }, [duration, zoomSpan]);

  // 真 P/R 评测弹窗
  const [evalOpen, setEvalOpen] = useState(false);
  const [evalLoading, setEvalLoading] = useState(false);
  const [evalData, setEvalData] = useState<{ evaluated_slots: number; gt_total: number; models: EvalRow[] } | null>(null);

  const loadSlots = useCallback(async () => {
    setLoading(true);
    try {
      const r = await request.get<never, { slots: BlindSlot[]; summary: typeof summary }>("/blind-gold/slots");
      setSlots(r.slots || []);
      setSummary(r.summary || { total: 0, completed: 0, pending: 0, segments_total: 0 });
    } catch {
      message.error("加载盲标黄金集失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadSlots(); }, [loadSlots]);

  const byDate = useMemo(() => {
    const m = new Map<string, BlindSlot[]>();
    for (const s of slots) {
      const arr = m.get(s.date) || [];
      arr.push(s);
      m.set(s.date, arr);
    }
    return m;
  }, [slots]);

  const calendarCells = useMemo(() => {
    const [y, mo] = month.split("-").map(Number);
    const first = new Date(y, mo - 1, 1);
    const daysInMonth = new Date(y, mo, 0).getDate();
    const startPad = (first.getDay() + 6) % 7; // 周一=0
    const cells: Array<{ date: string; day: number } | null> = [];
    for (let i = 0; i < startPad; i++) cells.push(null);
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({ date: `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`, day: d });
    }
    while (cells.length % 7 !== 0) cells.push(null);
    return cells;
  }, [month]);

  const shiftMonth = (delta: number) => {
    const [y, mo] = month.split("-").map(Number);
    const nd = new Date(y, mo - 1 + delta, 1);
    setMonth(`${nd.getFullYear()}-${String(nd.getMonth() + 1).padStart(2, "0")}`);
    setSelectedDate("");
  };

  const sampleBatch = async () => {
    setSampling(true);
    try {
      const r = await request.post<never, { added_count: number }>("/blind-gold/slots/sample", { count: 3 });
      message.success(r.added_count > 0 ? `已随机抽取 ${r.added_count} 个新盲标时段` : "暂无新的未抽取高活跃时段");
      await loadSlots();
    } catch {
      message.error("随机抽取失败");
    } finally {
      setSampling(false);
    }
  };

  const openBlindModal = useCallback(async (slot: BlindSlot, preferredCamLabel?: string) => {
    setOpenSlot(slot);
    const next = new URLSearchParams(searchParams);
    next.set("slot", slot.id);
    if (preferredCamLabel) next.set("cam", preferredCamLabel);
    setSearchParams(next, { replace: true });
    setDraftSegs(slot.segments || []);
    setMarkStart(null);
    setVideos([]);
    setImuEnv(null);
    setRawWave(null);
    setShowAiHints(false);
    setAiHints([]);
    setActiveSegId(slot.segments?.[0]?.id || null);
    setActiveVidIdx(0);
    setCurTime(0);
    setDuration(3600);
    setVidLoading(true);
    try {
      const r = await request.get<never, { slot: BlindSlot; videos: SlotVideo[] }>(`/blind-gold/slots/${encodeURIComponent(slot.id)}`);
      setOpenSlot(r.slot);
      setDraftSegs(r.slot.segments || []);
      setActiveSegId(r.slot.segments?.[0]?.id || null);
      const vs = r.videos || [];
      setVideos(vs);
      const wantCam = preferredCamLabel || searchParams.get("cam") || "";
      const wantIdx = wantCam ? vs.findIndex((x) => (x.label || x.real_cam) === wantCam || x.real_cam === wantCam) : -1;
      const initIdx = wantIdx >= 0 ? wantIdx : 0;
      setActiveVidIdx(initIdx);
      void loadSlotImu(r.slot.id, vs[initIdx]?.start_ts);
    } catch {
      message.error("加载录像失败");
    } finally {
      setVidLoading(false);
    }
  }, [searchParams, setSearchParams, loadSlotImu]);

  // 刷新或打开分享链接时自动恢复 ?slot=xxx
  useEffect(() => {
    const sid = searchParams.get("slot");
    if (!sid || !slots.length || openSlot?.id === sid || autoOpenedRef.current === sid) return;
    const hit = slots.find((x) => x.id === sid);
    if (hit) {
      autoOpenedRef.current = sid;
      void openBlindModal(hit, searchParams.get("cam") || undefined);
    }
  }, [slots, searchParams, openSlot, openBlindModal]);

  // 同步 month / date 到 URL
  useEffect(() => {
    const next = new URLSearchParams(searchParams);
    if (month && month !== "2026-12") next.set("month", month);
    else next.delete("month");
    if (selectedDate) next.set("date", selectedDate);
    else next.delete("date");
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true });
    }
  }, [month, selectedDate, searchParams, setSearchParams]);

  const saveSegments = useCallback(async (segs: BlindSegment[], completed: boolean, closeAfter = false) => {
    if (!openSlot) return;
    setSaving(true);
    try {
      const updated = await request.post<never, BlindSlot>(
        `/blind-gold/slots/${encodeURIComponent(openSlot.id)}/segments`,
        { segments: segs, completed },
      );
      setOpenSlot(updated);
      setDraftSegs(updated.segments || []);
      setSlots((old) => old.map((x) => (x.id === updated.id ? updated : x)));
      setSummary((prev) => {
        const list = slots.map((x) => (x.id === updated.id ? updated : x));
        return {
          total: list.length,
          completed: list.filter((x) => x.completed).length,
          pending: list.filter((x) => !x.completed).length,
          segments_total: list.reduce((a, x) => a + (x.segments?.length || 0), 0),
        };
        void prev;
      });
      if (completed) {
        message.success("已标记本小时盲标完成！");
        if (closeAfter) setOpenSlot(null);
      }
    } catch {
      message.error("保存失败");
    } finally {
      setSaving(false);
    }
  }, [openSlot, slots]);

  const handleMarkStart = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    setMarkStart(v.currentTime);
    message.info(`已记开始点 ${fmtSec(v.currentTime)}，看到抓挠结束按 E`);
  }, []);

  const handleMarkEnd = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (markStart == null) {
      message.warning("请先按 S 标记开始时间");
      return;
    }
    const end = v.currentTime;
    const st = Math.min(markStart, end);
    const ed = Math.max(markStart, end, st + 0.5);
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const seg: BlindSegment = { id, start_s: Number(st.toFixed(2)), end_s: Number(ed.toFixed(2)) };
    const next = [...draftSegsRef.current, seg].sort((a, b) => a.start_s - b.start_s);
    setDraftSegs(next);
    setActiveSegId(id);
    setMarkStart(null);
    message.success(`已记录抓挠段 ${fmtSec(seg.start_s, true)} – ${fmtSec(seg.end_s, true)}`);
    void saveSegments(next, openSlot?.completed || false);
  }, [markStart, saveSegments, openSlot]);

  const trimSeg = useCallback((id: string, edge: "start" | "end", newT: number) => {
    setDraftSegs((old) =>
      old.map((sg) => {
        if (sg.id !== id) return sg;
        if (edge === "start") return { ...sg, start_s: Number(Math.min(newT, sg.end_s - 0.5).toFixed(2)) };
        return { ...sg, end_s: Number(Math.max(newT, sg.start_s + 0.5).toFixed(2)) };
      }),
    );
  }, []);

  const nudgeActive = (edge: "start" | "end", delta: number) => {
    if (!activeSegId) return;
    const cur = draftSegsRef.current.find((sg) => sg.id === activeSegId);
    if (!cur) return;
    const target = Math.min(duration, Math.max(0, (edge === "start" ? cur.start_s : cur.end_s) + delta));
    const next = draftSegsRef.current.map((sg) => {
      if (sg.id !== activeSegId) return sg;
      if (edge === "start") return { ...sg, start_s: Number(Math.min(target, sg.end_s - 0.5).toFixed(2)) };
      return { ...sg, end_s: Number(Math.max(target, sg.start_s + 0.5).toFixed(2)) };
    });
    setDraftSegs(next);
    seekTo(target);
    void saveSegments(next, openSlot?.completed || false);
  };



  useEffect(() => {
    if (!openSlot) return;
    let raf = 0;
    const tick = () => {
      if (videoRef.current && !scrubbingRef.current) setCurTime(videoRef.current.currentTime);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const releaseScrub = () => { scrubbingRef.current = false; };
    window.addEventListener("pointerup", releaseScrub);
    window.addEventListener("blur", releaseScrub);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointerup", releaseScrub);
      window.removeEventListener("blur", releaseScrub);
    };
  }, [openSlot]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = speed;
  }, [speed, activeVidIdx, videos]);

  useEffect(() => {
    if (!openSlot) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "s" || e.key === "S") {
        e.preventDefault();
        handleMarkStart();
      } else if (e.key === "e" || e.key === "E") {
        e.preventDefault();
        handleMarkEnd();
      } else if (e.key === " ") {
        e.preventDefault();
        const v = videoRef.current;
        if (v) {
          if (v.paused) void v.play();
          else v.pause();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openSlot, handleMarkStart, handleMarkEnd]);

  const removeSeg = (id: string) => {
    const next = draftSegs.filter((s) => s.id !== id);
    setDraftSegs(next);
    void saveSegments(next, openSlot?.completed || false);
  };

  const deleteSlot = async (id: string) => {
    try {
      await request.delete(`/blind-gold/slots/${encodeURIComponent(id)}`);
      message.success("已删除盲标时段");
      await loadSlots();
    } catch {
      message.error("删除失败");
    }
  };

  const runEval = async () => {
    setEvalOpen(true);
    setEvalLoading(true);
    try {
      const r = await request.get<never, { evaluated_slots: number; gt_total: number; models: EvalRow[] }>("/blind-gold/evaluate?include_partial=false");
      setEvalData(r);
    } catch {
      message.error("评估失败");
    } finally {
      setEvalLoading(false);
    }
  };

  const visibleSlots = selectedDate ? slots.filter((s) => s.date === selectedDate) : slots;
  const activeVid = videos[activeVidIdx] || null;

  return (
    <div>
      <Card
        size="small"
        title={
          <Space size={10} wrap>
            <Button size="small" icon={<ArrowLeftOutlined />} onClick={() => nav("/projects")}>返回项目</Button>
            <span>🎯 盲标黄金集（零 AI 提示 · 测真实 P / R）</span>
            <Tag color="gold" style={{ margin: 0 }}>待盲标 {summary.pending}</Tag>
            <Tag color="success" style={{ margin: 0 }}>已完标 {summary.completed}</Tag>
            <Tag color="blue" style={{ margin: 0 }}>已标真抓挠 {summary.segments_total} 段</Tag>
          </Space>
        }
        extra={
          <Space size={8} wrap>
            <Button size="small" icon={<BarChartOutlined />} type="primary" ghost onClick={() => void runEval()}>
              真 P / R 评测
            </Button>
            <Button size="small" loading={sampling} onClick={() => void sampleBatch()}>
              🎲 再随机抽 3 小时
            </Button>
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void loadSlots()}>
              刷新
            </Button>
          </Space>
        }
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
          <Space size={6}>
            <Button size="small" icon={<LeftOutlined />} onClick={() => shiftMonth(-1)}>上一月</Button>
            <Tag color="purple" style={{ margin: 0, fontSize: 13, padding: "2px 10px" }}>{month}</Tag>
            <Button size="small" icon={<RightOutlined />} onClick={() => shiftMonth(1)}>下一月</Button>
            {selectedDate && (
              <Button size="small" type="link" onClick={() => setSelectedDate("")}>查看全部 ({slots.length})</Button>
            )}
          </Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            已抽样覆盖：佛山狗场-博朗旺 &amp; 公司影棚 ｜ 小/中/大体型 ｜ 均已校验录像正常
          </Text>
        </div>

        {/* 简洁日历网格 */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 6, marginBottom: 6 }}>
          {WEEKDAYS.map((w) => (
            <div key={w} style={{ textAlign: "center", fontSize: 12, color: token.colorTextSecondary, paddingBottom: 2 }}>{w}</div>
          ))}
          {calendarCells.map((cell, idx) => {
            if (!cell) return <div key={`pad-${idx}`} />;
            const list = byDate.get(cell.date) || [];
            const has = list.length > 0;
            const done = list.filter((x) => x.completed).length;
            const allDone = has && done === list.length;
            const active = selectedDate === cell.date;
            return (
              <div
                key={cell.date}
                onClick={() => has && setSelectedDate(active ? "" : cell.date)}
                style={{
                  minHeight: 62,
                  borderRadius: 6,
                  padding: "6px 8px",
                  cursor: has ? "pointer" : "default",
                  border: active
                    ? `1.5px solid ${token.colorPrimary}`
                    : has
                    ? `1px solid ${allDone ? "#52c41a" : "#faad14"}`
                    : `1px solid ${token.colorBorderSecondary}`,
                  background: allDone
                    ? "rgba(82,196,26,0.14)"
                    : has
                    ? "rgba(250,173,20,0.12)"
                    : "rgba(255,255,255,0.02)",
                  opacity: has ? 1 : 0.45,
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{String(cell.day).padStart(2, "0")}</span>
                  {has && (
                    <span style={{ fontSize: 11, color: allDone ? "#73d13d" : "#ffc53d" }}>
                      {allDone ? `✓ ${done}/${list.length}` : `${done}/${list.length}`}
                    </span>
                  )}
                </div>
                {has && (
                  <div style={{ fontSize: 11, color: token.colorTextSecondary }}>
                    {allDone ? "已完标" : `待盲标 ${list.length - done}h`}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* 时段列表 */}
        <Table<BlindSlot>
          rowKey="id"
          size="small"
          style={{ marginTop: 14 }}
          loading={loading}
          pagination={false}
          dataSource={visibleSlots}
          locale={{ emptyText: <Empty description="暂无盲标时段，点击右上角随机抽取" /> }}
          columns={[
            {
              title: "日期 / 时段", key: "dt", width: 190,
              render: (_: unknown, r) => (
                <Space size={6}>
                  <Text strong>{r.date}</Text>
                  <Tag style={{ margin: 0 }}>{String(r.hour).padStart(2, "0")}:00–{String(r.hour + 1).padStart(2, "0")}:00</Tag>
                </Space>
              ),
            },
            {
              title: "场地", dataIndex: "site", width: 140,
              render: (v: string) => SITE_ZH[v] || v,
            },
            {
              title: "狗狗 / 体型", key: "dog", width: 140,
              render: (_: unknown, r) => (
                <Space size={6}>
                  <Text strong>{r.dog_name}</Text>
                  <Tag color={r.size === "小" ? "cyan" : r.size === "大" ? "purple" : "blue"} style={{ margin: 0 }}>
                    {r.size || "?"}狗
                  </Tag>
                </Space>
              ),
            },
            {
              title: "状态", key: "st", width: 130,
              render: (_: unknown, r) => r.completed
                ? <Tag color="success" icon={<CheckCircleOutlined />}>已完标</Tag>
                : <Tag color="warning">待盲标</Tag>,
            },
            {
              title: "已标真抓挠", key: "cnt", width: 110,
              render: (_: unknown, r) => <Text>{r.segments?.length || 0} 段</Text>,
            },
            {
              title: "完成人 / 时间", key: "by", width: 180,
              render: (_: unknown, r) => r.completed_by
                ? <Text type="secondary" style={{ fontSize: 12 }}>{r.completed_by} · {(r.completed_at || "").replace("T", " ").slice(5, 16)}</Text>
                : <Text type="secondary" style={{ fontSize: 12 }}>—</Text>,
            },
            {
              title: "操作", key: "op", width: 160,
              render: (_: unknown, r) => (
                <Space size={8}>
                  <Button size="small" type={r.completed ? "default" : "primary"} icon={<PlayCircleOutlined />} onClick={() => void openBlindModal(r)}>
                    {r.completed ? "复看/修改" : "进入盲标"}
                  </Button>
                  <Popconfirm title="确认删除这个盲标时段？" onConfirm={() => void deleteSlot(r.id)}>
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      {/* 零 AI 干扰盲标播放器 */}
      <Modal
        open={!!openSlot}
        onCancel={() => {
          setOpenSlot(null);
          setMarkStart(null);
          const next = new URLSearchParams(searchParams);
          next.delete("slot");
          next.delete("cam");
          setSearchParams(next, { replace: true });
        }}
        width="100%"
        style={{ top: 0, maxWidth: "100%", width: "100%", height: "100%", padding: 0, margin: 0 }}
        styles={{
          wrapper: { overflow: "hidden" },
          content: { width: "100%", height: "100vh", borderRadius: 0, padding: 0, display: "flex", flexDirection: "column", overflow: "hidden", boxSizing: "border-box" },
          header: { margin: 0, padding: "6px 12px", flexShrink: 0, borderBottom: "1px solid rgba(255,255,255,0.08)" },
          body: { flex: 1, minHeight: 0, width: "100%", display: "flex", flexDirection: "column", padding: "4px 12px 6px", overflow: "hidden", boxSizing: "border-box" },
        }}
        footer={null}
        destroyOnClose
        title={
          openSlot && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, paddingRight: 28, overflowX: "auto", whiteSpace: "nowrap" }}>
              <Space size={6} style={{ flexShrink: 0 }}>
                <span style={{ fontSize: 13 }}>🎯 {openSlot.dog_name}</span>
                <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>{openSlot.date.slice(5)} {String(openSlot.hour).padStart(2, "0")}:00</Tag>
                {imuEnv?.chosen_imu && <Tag color="cyan" style={{ margin: 0, fontSize: 11 }}>{imuEnv.chosen_imu}</Tag>}
                <Segmented size="small" value={speed} onChange={(v) => setSpeed(Number(v))}
                  options={[1, 2, 4, 8, 16].map((x) => ({ value: x, label: `${x}×` }))} />
                {videos.length > 1 && (
                  <Segmented size="small" value={activeVidIdx}
                    onChange={(v) => {
                      const idx = Number(v);
                      setActiveVidIdx(idx);
                      if (openSlot && videos[idx]) {
                        void loadSlotImu(openSlot.id, videos[idx].start_ts);
                        const next = new URLSearchParams(searchParams);
                        next.set("cam", videos[idx].label || videos[idx].real_cam);
                        setSearchParams(next, { replace: true });
                      }
                    }}
                    options={videos.map((v, i) => ({ value: i, label: v.label || `${v.real_cam}${v.is_preferred ? "★" : ""}` }))} />
                )}
              </Space>
              <Space size={5} style={{ flexShrink: 0 }}>
                <Button size="small" type={showActive ? "primary" : "default"} ghost={showActive} onClick={() => setShowActive((x) => !x)}>
                  活跃区{imuEnv?.active_total_s ? ` ${Math.round(imuEnv.active_total_s / 60)}m` : ""}
                </Button>
                <Button size="small" loading={aiHintsLoading}
                  style={showAiHints ? { borderColor: "#e879f9", color: "#f5d0fe", background: "rgba(217,70,239,0.18)" } : undefined}
                  onClick={() => {
                    const next = !showAiHints;
                    setShowAiHints(next);
                    if (next && openSlot && aiHints.length === 0) void loadSlotAiHints(openSlot.id, videos[activeVidIdx]?.start_ts);
                  }}>
                  {showAiHints ? `👁 AI(${aiHints.length})` : "👁 AI提示"}
                </Button>
                {showAiHints && aiHints.length > 0 && (
                  <>
                    <Button size="small" onClick={() => {
                      const prev = [...aiHints].reverse().find((h) => h.start_s < curTime - 1.5) || aiHints[aiHints.length - 1];
                      seekTo(Math.max(0, prev.start_s - 1), true, false);
                    }}>◀AI</Button>
                    <Button size="small" onClick={() => {
                      const nxt = aiHints.find((h) => h.start_s > curTime + 1.5) || aiHints[0];
                      seekTo(Math.max(0, nxt.start_s - 1), true, false);
                    }}>AI▶</Button>
                  </>
                )}
                <Button size="small" type={markStart != null ? "primary" : "default"} onClick={handleMarkStart}>
                  {markStart != null ? `S:${fmtSec(markStart)}` : "S开始"}
                </Button>
                <Button size="small" danger={markStart != null} type={markStart != null ? "primary" : "default"} disabled={markStart == null} onClick={handleMarkEnd}>
                  E结束
                </Button>
              </Space>
            </div>
          )
        }
      >

        {vidLoading ? (
          <Card size="small" loading style={{ height: 420 }} />
        ) : !activeVid ? (
          <Alert type="warning" showIcon message="该时段未找到对应录像文件，请检查机位或更换其他盲标时段。" />
        ) : (
          <div style={{ background: "#000", borderRadius: 6, overflow: "hidden", flex: 1, minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <video
              ref={videoRef}
              key={activeVid.url}
              src={activeVid.url}
              controls
              style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }}
              onLoadedMetadata={() => {
                if (videoRef.current) {
                  videoRef.current.playbackRate = speed;
                  if (Number.isFinite(videoRef.current.duration) && videoRef.current.duration > 10) {
                    setDuration(videoRef.current.duration);
                  }
                }
              }}
            />
          </div>
        )}

        <div style={{ marginTop: 4, display: "flex", flexDirection: "column", gap: 4, flexShrink: 0 }}>
          <BlindImuTimeline
            energy={imuEnv?.energy || []}
            activeRanges={showActive ? imuEnv?.active_ranges : undefined}
            aiHints={showAiHints ? aiHints : undefined}
            duration={duration}
            currentTime={curTime}
            segments={draftSegs}
            activeSegId={activeSegId}
            markStart={markStart}
            winStart={0}
            winSpan={duration}
            height={56}
            rawWave={rawWave}
            rawMode={rawMode === "energy" ? "energy" : "3ax"}
            onSeek={(t) => seekTo(t, true, true)}
            onSeekEnd={(t) => seekTo(t, true, false)}
            onSelectSeg={setActiveSegId}
            onTrimSeg={trimSeg}
            onCommitTrim={() => void saveSegments(draftSegsRef.current, openSlot?.completed || false)}
            label=""
          />
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <Space size={6}>
              <Segmented size="small" value={rawMode} onChange={(v) => setRawMode(v as "3ax" | "6ax" | "energy")}
                options={[
                  { value: "3ax", label: "3轴波形" },
                  { value: "6ax", label: "6轴波形", disabled: rawWave != null && !rawWave.has_gyro },
                  { value: "energy", label: "能量包络" },
                ]} />
              <Text type="secondary" style={{ fontSize: 12, marginLeft: 4 }}>视野：</Text>
              <Button size="small" onClick={() => setZoomSpan((z) => { const nz = Math.max(10, Math.round(z / 1.4)); setZoomStart((st) => Math.max(0, Math.min(Math.max(0, duration - nz), st + (z - nz) / 2))); return nz; })}>放大 +</Button>
              <Button size="small" onClick={() => setZoomSpan((z) => { const nz = Math.min(600, Math.round(z * 1.4)); setZoomStart((st) => Math.max(0, Math.min(Math.max(0, duration - nz), st + (z - nz) / 2))); return nz; })}>缩小 -</Button>
              <Segmented size="small" value={[10, 30, 60, 120, 300].includes(zoomSpan) ? zoomSpan : 0} onChange={(v) => { const nz = Number(v); if (nz > 0) { setZoomStart((st) => Math.max(0, Math.min(Math.max(0, duration - nz), st + (zoomSpan - nz) / 2))); setZoomSpan(nz); } }}
                options={[
                  { value: 10, label: "10秒" },
                  { value: 30, label: "30秒" },
                  { value: 60, label: "1分钟" },
                  { value: 120, label: "2分钟" },
                  { value: 300, label: "5分钟" },
                ]} />
              
            </Space>
            {draftSegs.some((x) => x.id === activeSegId) && (() => {
              const seg = draftSegs.find((x) => x.id === activeSegId)!;
              return (
                <Space size={4} wrap>
                  <Tag color="green" style={{ margin: 0 }}>
                    当前 {fmtSec(seg.start_s, true)}–{fmtSec(seg.end_s, true)}
                  </Tag>
                  <Button size="small" onClick={() => nudgeActive("start", -1)}>起点-1s</Button>
                  <Button size="small" onClick={() => nudgeActive("start", -0.2)}>-0.2s</Button>
                  <Button size="small" onClick={() => nudgeActive("start", 0.2)}>+0.2s</Button>
                  <Button size="small" onClick={() => nudgeActive("start", 1)}>+1s</Button>
                  <Text type="secondary">|</Text>
                  <Button size="small" onClick={() => nudgeActive("end", -1)}>终点-1s</Button>
                  <Button size="small" onClick={() => nudgeActive("end", -0.2)}>-0.2s</Button>
                  <Button size="small" onClick={() => nudgeActive("end", 0.2)}>+0.2s</Button>
                  <Button size="small" onClick={() => nudgeActive("end", 1)}>+1s</Button>
                </Space>
              );
            })()}
          </div>
          <BlindImuTimeline
            energy={imuEnv?.energy || []}
            activeRanges={showActive ? imuEnv?.active_ranges : undefined}
            aiHints={showAiHints ? aiHints : undefined}
            duration={duration}
            currentTime={curTime}
            segments={draftSegs}
            activeSegId={activeSegId}
            markStart={markStart}
            winStart={Math.max(0, Math.min(Math.max(0, duration - zoomSpan), zoomStart))}
            winSpan={zoomSpan}
            height={132}
            rawWave={rawWave}
            rawMode={rawMode}
            onSeek={(t) => seekTo(t, false, true)}
            onSeekEnd={(t) => seekTo(t, false, false)}
            onSelectSeg={setActiveSegId}
            onTrimSeg={trimSeg}
            onCommitTrim={() => void saveSegments(draftSegsRef.current, openSlot?.completed || false)}
            onWheelZoom={(dy, dx, ctrlKey) => {
              if (ctrlKey) {
                setZoomSpan((z) => {
                  const nz = Math.max(10, Math.min(600, Math.round(dy < 0 ? z * 0.8 : z * 1.25)));
                  setZoomStart((st) => Math.max(0, Math.min(Math.max(0, duration - nz), st + (z - nz) / 2)));
                  return nz;
                });
              } else {
                const rawD = Math.abs(dx) > Math.abs(dy) ? dx : dy;
                const step = Math.max(1, zoomSpan * 0.08) * (rawD > 0 ? 1 : -1);
                setZoomStart((st) => Math.max(0, Math.min(Math.max(0, duration - zoomSpan), st + step)));
              }
            }}
            label=""
          />
        </div>

        <div style={{ marginTop: 4, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <div style={{ flex: 1, minWidth: 300 }}>
            <Text strong style={{ fontSize: 13 }}>已标真抓挠（{draftSegs.length} 段）</Text>
            <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>空格播放/暂停 · S 开始 · E 结束（自动保存）</Text>
            <div style={{ marginTop: 8, display: "flex", flexWrap: "wrap", gap: 6 }}>
              {draftSegs.length === 0 ? (
                <Text type="secondary" style={{ fontSize: 12 }}>暂未标记抓挠段（如果完整看完确实没抓挠，直接点右侧「本小时已完整看完」）</Text>
              ) : draftSegs.map((sg, i) => (
                <Tag
                  key={sg.id}
                  color={sg.id === activeSegId ? "green" : "default"}
                  closable
                  onClose={(e) => { e.preventDefault(); removeSeg(sg.id); }}
                  style={{ cursor: "pointer", margin: 0, padding: "2px 8px" }}
                  onClick={() => {
                    setActiveSegId(sg.id);
                    seekTo(Math.max(0, sg.start_s - 1));
                    if (videoRef.current) void videoRef.current.play();
                  }}
                >
                  #{i + 1} {fmtSec(sg.start_s)}–{fmtSec(sg.end_s)}（{(sg.end_s - sg.start_s).toFixed(1)}s）
                </Tag>
              ))}
            </div>
          </div>

          <Button
            type="primary"
            icon={<CheckCircleOutlined />}
            loading={saving}
            onClick={() => void saveSegments(draftSegs, true, true)}
          >
            本小时已完整看完
          </Button>
        </div>
      </Modal>

      {/* 真 P / R 评测看板 */}
      <Modal
        open={evalOpen}
        onCancel={() => setEvalOpen(false)}
        footer={null}
        width="min(880px, 95vw)"
        title="📊 真 P / R 评测看板（基于盲标黄金集）"
      >
        {evalLoading ? (
          <Card loading bordered={false} />
        ) : !evalData || evalData.evaluated_slots === 0 ? (
          <Alert
            type="info"
            showIcon
            message="还没有已完标的盲标时段"
            description="请先在日历中选择一个时段，完整观看并点击「本小时已完整看完」，系统即可自动对撞所有模型算出真实的精确率 P 和召回率 R。"
          />
        ) : (
          <>
            <Alert
              type="success"
              showIcon
              style={{ marginBottom: 12 }}
              message={`已参与评测：${evalData.evaluated_slots} 个盲标小时 ｜ 人工真抓挠合计 ${evalData.gt_total} 段（按 ±2s 重叠判定命中）`}
            />
            <Table<EvalRow>
              rowKey="model"
              size="small"
              pagination={false}
              dataSource={evalData.models}
              columns={[
                { title: "模型", dataIndex: "label" },
                { title: "覆盖小时", dataIndex: "slots_covered", width: 80, align: "right" },
                { title: "预测数", dataIndex: "pred_total", width: 70, align: "right" },
                { title: "命中 TP", dataIndex: "tp", width: 75, align: "right" },
                { title: "误报 FP", dataIndex: "fp", width: 75, align: "right" },
                { title: "漏报 FN", dataIndex: "fn", width: 75, align: "right" },
                {
                  title: "P 精确率", dataIndex: "precision", width: 90, align: "right",
                  render: (v: number) => <Tag color={v >= 90 ? "success" : v >= 80 ? "warning" : "error"} style={{ margin: 0 }}>{v.toFixed(1)}%</Tag>,
                },
                {
                  title: "R 召回率", dataIndex: "recall", width: 90, align: "right",
                  render: (v: number) => <Tag color={v >= 90 ? "success" : v >= 80 ? "warning" : "error"} style={{ margin: 0 }}>{v.toFixed(1)}%</Tag>,
                },
                {
                  title: "F1", dataIndex: "f1", width: 80, align: "right",
                  render: (v: number) => <Text strong>{v.toFixed(1)}%</Text>,
                },
              ]}
            />
          </>
        )}
      </Modal>
    </div>
  );
}
