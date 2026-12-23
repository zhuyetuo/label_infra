import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Col,
  Modal,
  Popconfirm,
  Popover,
  Progress,
  Row,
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
import {
  CameraOutlined,
  ClearOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  HddOutlined,
  PauseCircleOutlined,
  PoweroffOutlined,
  QuestionCircleOutlined,
  ReloadOutlined,
  WifiOutlined,
} from "@ant-design/icons";
import request from "@/utils/request";

const { Text, Title } = Typography;

interface CollectorImu {
  imu: string;
  mac?: string;
  dog_name?: string;
  dog_breed?: string;
  connected: boolean;
  hz: number;
  rssi: number | null;
  still_sec?: number;
  battery_pct?: number | null;
  battery_volts?: number | null;
  battery_charging?: boolean;
}

interface BatHistPt { ts: number; t: string; v: number; p: number | null; }
interface BatHistEntry {
  pts: BatHistPt[];
  first_t: string;
  last_t: string;
  first_v: number;
  last_v: number;
  last_p: number | null;
  min_v: number;
  max_v: number;
  dv: number;
  rate_vh: number;
  n: number;
}

interface CollectorCam {
  label: string;
  connected: boolean;
  fps: number;
  down_sec?: number;
}

interface RestartState {
  status: "pending" | "running" | "waiting" | "done" | "error" | "no_heartbeat" | string;
  action?: "restart" | "stop" | string;
  message?: string;
  requested_at?: number;
  finished_at?: number;
}

interface TunnelState {
  ok: boolean;
  msg?: string;
  checked_at?: number;
}

/** 指令执行中（含已执行、等心跳）：按钮转圈且不让重复点 */
const restartInFlight = (rs?: RestartState | null) =>
  !!rs && (rs.status === "pending" || rs.status === "running" || rs.status === "waiting");

/** 启动/关闭指令的进度和结果，一行字直接显示在页面上，不用悬停 */
function RestartStatusLine({ rs }: { rs?: RestartState | null }) {
  if (!rs || !rs.message) return null;
  const bad = rs.status === "error" || rs.status === "no_heartbeat";
  const ok = rs.status === "done";
  const color = bad ? "#ff7875" : ok ? "#73d13d" : "#69b1ff";
  const icon = bad ? "✗" : ok ? "✓" : "⏳";
  const verb = rs.action === "stop" ? "关闭录制" : "启动录制";
  return (
    <span style={{ fontSize: 11, color, lineHeight: 1.4 }}>
      {icon} {verb}：{rs.message}
    </span>
  );
}

interface CollectorNode {
  collector_id: string;
  hostname: string;
  site: string;
  role: "indoor" | "outdoor";
  ip: string;
  last_seen: number;
  online: boolean;
  age_sec: number;
  cameras: CollectorCam[];
  imus: CollectorImu[];
  restart_state?: RestartState | null;
  tunnel?: TunnelState | null;
}

interface OwnerInfo {
  owner: string;
  reason: string;
  updated_at: number;
  locked_until: number;
  pin?: string;
}

interface RoamEvent {
  ts: number;
  imu: string;
  from_id: string;
  to_id: string;
  reason: string;
}

interface HubStatusResp {
  server_ts: number;
  roam_enabled: boolean;
  auto_sync_nas?: boolean;
  thresholds?: {
    outdoor_min_rssi: number;
    strong_rssi: number;
    low_hz_threshold: number;
    low_hz_hold_s: number;
    switch_cooldown_s: number;
  };
  collectors: CollectorNode[];
  owners: Record<string, OwnerInfo>;
  events: RoamEvent[];
}

interface SyncDayRow {
  key: string;
  collector_id: string;
  day_dir: string;
  day_sort: string;
  is_today: boolean;
  total_files: number;
  total_bytes: number;
  cache_files: number;
  cache_bytes: number;
  cache_clean: boolean;
  keep_files: number;
  keep_bytes: number;
  synced_files: number;
  synced_bytes: number;
  missing_files: number;
  mismatch_files: number;
  missing_sample?: string[];
  mismatch_sample?: string[];
  nas_status: "recording" | "synced" | "mismatch" | "partial" | "unsynced" | "empty" | string;
}

interface SyncJob {
  key: string;
  collector_id: string;
  day_dir: string;
  action: string;
  step?: string;
  row_key?: string;
  lane?: "cleanup" | "copy" | string;
  queue_pos?: number;
  status: "pending" | "running" | "done" | "error" | string;
  percent?: number;
  message?: string;
  copied_files?: number;
  need_files?: number;
  copied_bytes?: number;
  need_bytes?: number;
  speed_bps?: number;
  avg_speed_bps?: number;
  eta_s?: number;
  current_file?: string;
}

function fmtSpeed(bps?: number): string {
  if (!bps || bps <= 0) return "测速中";
  const mb = bps / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB/s` : `${Math.round(bps / 1024)} KB/s`;
}

function speedColor(bps?: number): string {
  if (!bps || bps <= 0) return "default";
  const mb = bps / (1024 * 1024);
  if (mb >= 30) return "green";
  if (mb >= 8) return "gold";
  return "orange";
}

function speedLabel(bps?: number): string {
  if (!bps || bps <= 0) return "";
  const mb = bps / (1024 * 1024);
  if (mb >= 30) return "网络好";
  if (mb >= 8) return "网络一般";
  return "网络慢";
}

function fmtEta(s?: number): string {
  if (s == null || s < 0) return "估算中";
  if (s < 60) return `${s} 秒`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分 ${s % 60} 秒`;
}

interface DiskDriveInfo {
  drive: string;
  total_bytes: number;
  used_bytes: number;
  free_bytes: number;
  used_pct: number;
}

interface HourlyPcHealth {
  ok: boolean;
  hour: string;
  day_dir?: string;
  paired_csv: number;
  paired_mp4: number;
  raw_cam: number;
  raw_imu: number;
  message: string;
  failed_hours_today?: { hour: string; message: string }[];
  checked_at?: number;
}

interface ImuDiagResp {
  ok: boolean;
  error?: string;
  collector_id?: string;
  imu_label?: string;
  mac?: string;
  ble_found?: boolean;
  ble_rssi?: number | null;
  ble_name?: string;
  ble_err?: string;
  live_connected?: boolean;
  live_hz?: number;
  other_pcs?: { collector_id: string; hz: number }[];
  verdict_code?: string;
  verdict_level?: "success" | "info" | "warning" | "error";
  verdict_title?: string;
  verdict_detail?: string;
  log_lines?: string[];
  checked_at?: number;
}

interface SyncStatusResp {
  scanned_at: number;
  errors: Record<string, string>;
  disks?: Record<string, DiskDriveInfo[]>;
  hourly_health?: {
    checked_at: number;
    target_hour: string;
    pcs: Record<string, HourlyPcHealth>;
  };
  rows: SyncDayRow[];
  jobs: SyncJob[];
}

function fmtBytes(n: number): string {
  if (!n || n <= 0) return "0 B";
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

function fmtTs(ts: number): string {
  if (!ts) return "-";
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function rssiBadge(rssi: number): { text: string; color: string } {
  if (rssi >= -68) return { text: "强", color: "green" };
  if (rssi >= -82) return { text: "中", color: "gold" };
  return { text: "弱", color: "orange" };
}

const COLLECTOR_LABELS: Record<string, string> = {
  bolangwang1: "佛山狗场博朗旺电脑1",
  bolangwang2: "佛山狗场博朗旺电脑2",
  bolangwang3: "佛山狗场博朗旺电脑3",
  yingpeng: "公司影棚",
};

const COLLECTOR_COLORS: Record<string, string> = {
  yingpeng: "green",
  bolangwang1: "blue",
  bolangwang2: "cyan",
  bolangwang3: "purple",
};

function collectorLabel(cid: string): string {
  return COLLECTOR_LABELS[cid] || cid;
}

function collectorColor(cid: string): string {
  return COLLECTOR_COLORS[cid] || "default";
}

function collectorRoleText(cid: string, collectors?: CollectorNode[]): string {
  const found = collectors?.find((c) => c.collector_id === cid);
  if (found) return found.role === "outdoor" ? "户外" : "室内";
  return cid === "bolangwang3" ? "户外" : "室内";
}

function renderLogReason(reason: string, collectors?: CollectorNode[]) {
  if (!reason) return "-";
  const text = reason.replace(
    /\b(bolangwang[123]|yingpeng)\b/g,
    (m) => `${collectorLabel(m)}(${collectorRoleText(m, collectors)})`
  );
  const m = text.match(/^(.*?)\s*\(RSSI\s*(-?\d+)\s*dBm\)\s*$/i);
  if (!m) return text;
  const rssi = Number(m[2]);
  const rb = rssiBadge(rssi);
  return (
    <Space size={6} wrap>
      <span>{m[1]}</span>
      <Tag color={rb.color} style={{ margin: 0, fontSize: 11 }}>
        信号{rb.text} {rssi}
      </Tag>
    </Space>
  );
}

/** 博朗旺狗场室内按笼子分组：每个笼子对应 1 路摄像头 + 2 个轮换项圈 */
const CAGE_MAP: Record<string, Array<{ cage: string; cam: string; imus: string[] }>> = {
  bolangwang1: [
    { cage: "笼子1", cam: "cam1", imus: ["imu9", "imu10"] },
    { cage: "笼子2", cam: "cam2", imus: ["imu11", "imu12"] },
    { cage: "笼子3", cam: "cam3", imus: ["imu13", "imu14"] },
  ],
  bolangwang2: [
    { cage: "笼子4", cam: "cam4", imus: ["imu15", "imu16"] },
    { cage: "笼子5", cam: "cam5", imus: ["imu17", "imu18"] },
    { cage: "笼子6", cam: "cam6", imus: ["imu19", "imu20"] },
  ],
};

const IMU_TO_CAGE: Record<string, string> = {};
for (const rows of Object.values(CAGE_MAP)) {
  for (const row of rows) {
    for (const im of row.imus) IMU_TO_CAGE[im.toLowerCase()] = row.cage;
  }
}

/** 双缓冲平滑预览图：后台预加载新帧，成功后再切换，永不提前变黑或因单次失败卡黑 */
function SmoothSnapshotImg({
  src,
  alt,
  style,
}: {
  src: string;
  alt: string;
  style?: React.CSSProperties;
}) {
  const [shownSrc, setShownSrc] = useState<string | null>(null);
  const [failCount, setFailCount] = useState(0);
  const [retrySeq, setRetrySeq] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;
    const loader = new Image();
    loader.onload = () => {
      if (cancelled) return;
      setShownSrc(loader.src);
      setFailCount(0);
    };
    loader.onerror = () => {
      if (cancelled) return;
      setFailCount((n) => n + 1);
      // 首次还没拿到画面时，2.5 秒后自动重试，不等下一轮 12 秒
      retryTimer = window.setTimeout(() => {
        if (!cancelled) setRetrySeq((s) => s + 1);
      }, 2500);
    };
    const sep = src.includes("?") ? "&" : "?";
    loader.src = retrySeq > 0 ? `${src}${sep}_r=${retrySeq}` : src;
    return () => {
      cancelled = true;
      loader.onload = null;
      loader.onerror = null;
      if (retryTimer) window.clearTimeout(retryTimer);
    };
  }, [src, retrySeq]);

  // 切换监控对象（如弹窗换摄像头）时重置，避免短暂残留上一个镜头画面
  const baseKey = src.split("?")[0];
  const prevBaseRef = useRef(baseKey);
  useEffect(() => {
    if (prevBaseRef.current !== baseKey) {
      prevBaseRef.current = baseKey;
      setShownSrc(null);
      setFailCount(0);
      setRetrySeq(0);
    }
  }, [baseKey]);

  if (!shownSrc) {
    return (
      <div
        style={{
          width: "100%",
          height: "100%",
          minHeight: 72,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 11,
          color: "var(--sl-text3)",
          background: "#141414",
        }}
      >
        {failCount >= 2 ? "画面重连中..." : "加载画面中..."}
      </div>
    );
  }

  return (
    <>
      <img src={shownSrc} alt={alt} style={style} />
      {failCount >= 3 && (
        <span
          style={{
            position: "absolute",
            right: 4,
            bottom: 4,
            fontSize: 10,
            padding: "1px 5px",
            borderRadius: 3,
            background: "rgba(0,0,0,0.68)",
            color: "#faad14",
            pointerEvents: "none",
          }}
        >
          画面暂未更新
        </span>
      )}
    </>
  );
}

function fmtDownDur(sec?: number | null): string {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p2 = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${p2(h)}:${p2(m)}:${p2(r)}` : `00:${p2(m)}:${p2(r)}`;
}

function fmtDownSince(downSec?: number | null, refEpochSec?: number | null): string {
  const s = Math.max(0, Math.round(downSec || 0));
  if (s <= 0) return "";
  const baseMs = refEpochSec && refEpochSec > 1e9 ? refEpochSec * 1000 : Date.now();
  const d = new Date(baseMs - s * 1000);
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

export default function Collectors() {
  const [data, setData] = useState<HubStatusResp | null>(null);
  const [batHist, setBatHist] = useState<Record<string, BatHistEntry>>({});
  const [batAutoScale, setBatAutoScale] = useState<boolean>(true);

  useEffect(() => {
    let alive = true;
    const loadBat = async () => {
      try {
        const res = (await request.get("/collector/battery-history?hours=24")) as unknown as { hours?: number; imus?: Record<string, BatHistEntry> };
        if (alive && res?.imus) setBatHist(res.imus);
      } catch { /* ignore */ }
    };
    void loadBat();
    const t = window.setInterval(() => { void loadBat(); }, 60000);
    return () => { alive = false; window.clearInterval(t); };
  }, []);

  const analyzeBatteryTrend = (hist: BatHistEntry | undefined, vNow: number | null, hwCharging?: boolean) => {
    const linReg = (arr: BatHistPt[]) => {
      if (arr.length < 2) return { slope: 0, dv: 0, dt: 0, mean: arr[0]?.v ?? (vNow ?? 0) };
      const t0 = arr[0].ts;
      const dt = (arr[arr.length - 1].ts - t0) / 3600;
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      const n = arr.length;
      for (const p of arr) {
        const x = (p.ts - t0) / 3600;
        const y = p.v;
        sx += x; sy += y; sxx += x * x; sxy += x * y;
      }
      const denom = n * sxx - sx * sx;
      const slope = denom > 1e-6 ? (n * sxy - sx * sy) / denom : 0;
      return { slope, dv: slope * dt, dt, mean: sy / n };
    };

    if (!hist || hist.pts.length < 3) {
      if (hwCharging || (vNow != null && vNow >= 4.55)) {
        return { state: "charging" as const, dv1h: 0, rate1h: 0, dv2h: 0, rate2h: 0, dt2h: 0 };
      }
      return { state: "discharging" as const, dv1h: 0, rate1h: 0, dv2h: 0, rate2h: 0, dt2h: 0 };
    }
    const pts = hist.pts;
    const tEnd = pts[pts.length - 1].ts;
    const vCur = vNow ?? pts[pts.length - 1].v;
    const w1Pts = pts.filter((p) => tEnd - p.ts <= 3600);
    const w2Pts = pts.filter((p) => tEnd - p.ts <= 7200);
    const w6Pts = pts.filter((p) => tEnd - p.ts <= 21600);
    const r1 = linReg(w1Pts.length >= 3 ? w1Pts : pts.slice(-3));
    const r2 = linReg(w2Pts.length >= 3 ? w2Pts : pts);
    const peak6h = Math.max(...(w6Pts.length ? w6Pts : pts).map((p) => p.v));
    const dropFromPeak = peak6h - vCur;

    // 1) Actively charging: recent 1h OLS slope is genuinely climbing (>= +0.04V/h and >= +0.03V)
    if (r1.dt >= 0.2 && r1.slope >= 0.04 && r1.dv >= 0.03) {
      return { state: "charging" as const, dv1h: r1.dv, rate1h: r1.slope, dv2h: r2.dv, rate2h: r2.slope, dt2h: r2.dt };
    }
    // 2) Physically on 5V USB charger bus (>= 4.55V): no unplugged Li-ion cell can be >= 4.55V
    if (vCur >= 4.55) {
      return { state: (r2.dt < 0.75 ? "charging" : "plugged_full") as "charging" | "plugged_full", dv1h: r1.dv, rate1h: r1.slope, dv2h: r2.dv, rate2h: r2.slope, dt2h: r2.dt };
    }
    // 3) Plugged in & full on high plateau (>= 4.10V): still near recent 6h peak (not dropped off unplug cliff) and 2h trend flat/rising
    if (r2.dt >= 0.75 && vCur >= 4.10 && dropFromPeak <= 0.06 && r2.slope >= -0.015) {
      return { state: "plugged_full" as const, dv1h: r1.dv, rate1h: r1.slope, dv2h: r2.dv, rate2h: r2.slope, dt2h: r2.dt };
    }
    // 4) Unplugged & discharging
    return { state: "discharging" as const, dv1h: r1.dv, rate1h: r1.slope, dv2h: r2.dv, rate2h: r2.slope, dt2h: r2.dt };
  };

  const renderBatteryChart = (
    hist: BatHistEntry | undefined,
    vNow: number | null,
    opts: { W: number; H: number; autoScale: boolean; fullWidth?: boolean; showToggle?: boolean }
  ) => {
    if (!hist || hist.pts.length < 2) return null;
    const pts = hist.pts;
    const vs = pts.map((pt) => pt.v);
    const rawMin = Math.min(...vs);
    const rawMax = Math.max(...vs);
    let vMin: number;
    let vMax: number;
    if (opts.autoScale) {
      const span = Math.max(0.16, rawMax - rawMin);
      const pad = span * 0.22;
      vMin = Math.max(2.8, Math.floor((rawMin - pad) * 100) / 100);
      vMax = Math.min(5.2, Math.ceil((rawMax + pad) * 100) / 100);
    } else {
      vMin = Math.min(3.3, Math.floor((rawMin - 0.05) * 10) / 10);
      vMax = Math.max(4.6, Math.ceil((rawMax + 0.05) * 10) / 10);
    }
    const vMid = (vMin + vMax) / 2;
    const { W, H } = opts;
    const pL = 44, pR = 12, pT = 10, pB = 20;
    const toX = (i: number) => pL + (i / Math.max(1, pts.length - 1)) * (W - pL - pR);
    const toY = (v: number) => pT + (1 - (v - vMin) / Math.max(0.05, vMax - vMin)) * (H - pT - pB);
    const coords = pts.map((pt, i) => [toX(i), toY(pt.v)] as const);
    const poly = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const area = `${pL},${(H - pB).toFixed(1)} ${poly} ${(W - pR).toFixed(1)},${(H - pB).toFixed(1)}`;
    const tr = analyzeBatteryTrend(hist, vNow);
    const stroke = (vNow != null && vNow <= 3.60) ? "#ff4d4f" : (tr.state === "charging" ? "#69b1ff" : tr.state === "plugged_full" ? "#36cfc9" : "#52c41a");
    const fillCol = (vNow != null && vNow <= 3.60) ? "rgba(255,77,79,0.14)" : (tr.state === "charging" ? "rgba(105,177,255,0.14)" : tr.state === "plugged_full" ? "rgba(54,207,201,0.14)" : "rgba(82,196,26,0.14)");
    const showLowLine = 3.55 >= vMin && 3.55 <= vMax;
    const [x0, y0] = coords[0];
    const [x1, y1] = coords[coords.length - 1];
    return (
      <div style={{ margin: "6px 0 6px", background: "rgba(0,0,0,0.38)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 6, padding: "8px 10px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11, color: "#bbb", marginBottom: 4, gap: 8 }}>
          <span>
            近24h电压趋势 ({hist.n}点) · {hist.first_v.toFixed(2)}V → <b style={{ color: stroke }}>{hist.last_v.toFixed(2)}V</b>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <span style={{ color: hist.dv < -0.02 ? "#faad14" : stroke, fontWeight: 600 }}>
              {hist.dv >= 0 ? `+${hist.dv.toFixed(2)}V` : `${hist.dv.toFixed(2)}V`} ({hist.rate_vh >= 0 ? `+${hist.rate_vh}` : hist.rate_vh}V/h)
            </span>
            {opts.showToggle && (
              <Button
                size="small"
                type="link"
                style={{ padding: 0, height: "auto", fontSize: 11 }}
                onClick={() => setBatAutoScale((v) => !v)}
              >
                {opts.autoScale ? "切固定3.3~4.6V" : "切自适应放大"}
              </Button>
            )}
          </span>
        </div>
        <svg
          width={opts.fullWidth ? "100%" : W}
          height={opts.fullWidth ? undefined : H}
          viewBox={`0 0 ${W} ${H}`}
          style={{ display: "block", width: opts.fullWidth ? "100%" : W, height: opts.fullWidth ? "auto" : H }}
        >
          {[vMax, vMid, vMin].map((tick, idx) => (
            <g key={idx}>
              <line x1={pL} y1={toY(tick)} x2={W - pR} y2={toY(tick)} stroke="#3a3a3a" strokeDasharray="3 3" />
              <text x={pL - 5} y={toY(tick) + 3.5} textAnchor="end" fontSize="10" fill="#999">
                {tick.toFixed(2)}V
              </text>
            </g>
          ))}
          {showLowLine && (
            <g>
              <line x1={pL} y1={toY(3.55)} x2={W - pR} y2={toY(3.55)} stroke="#ff4d4f" strokeOpacity="0.6" strokeDasharray="4 2" />
              <text x={W - pR - 2} y={toY(3.55) - 3} textAnchor="end" fontSize="9.5" fill="#ff7875">3.55V 低电线</text>
            </g>
          )}
          <polygon points={area} fill={fillCol} />
          <polyline fill="none" stroke={stroke} strokeWidth="2.2" strokeLinejoin="round" points={poly} />
          <circle cx={x0} cy={y0} r="2.8" fill={stroke} />
          <circle cx={x1} cy={y1} r="3.4" fill={stroke} stroke="#111" strokeWidth="1" />
          <text x={pL} y={H - 4} fontSize="10" fill="#888">{hist.first_t}</text>
          <text x={W - pR} y={H - 4} textAnchor="end" fontSize="10" fill="#888">{hist.last_t}</text>
        </svg>
      </div>
    );
  };

  const findOtherConnected = (selfCid: string, imuName: string) => {
    const key = imuName.toLowerCase();
    for (const col of data?.collectors || []) {
      if (col.collector_id === selfCid || !col.online) continue;
      const rec = (col.imus || []).find((m) => m.imu.toLowerCase() === key && m.connected);
      if (rec) {
        const isOutdoor = col.role === "outdoor" || col.collector_id === "bolangwang3";
        return { cid: col.collector_id, hz: rec.hz, isOutdoor, rec };
      }
    }
    return null;
  };

  const renderImuTooltip = (c: CollectorNode, im: CollectorImu, hasRssi: boolean) => {
    const hist = batHist[im.imu];
    const otherConn = !im.connected ? findOtherConnected(c.collector_id, im.imu) : null;
    const liveIm = otherConn ? otherConn.rec : im;
    const vNow = liveIm.battery_volts ?? hist?.last_v ?? null;
    const pNow = liveIm.battery_pct ?? hist?.last_p ?? null;
    let diagBadge: React.ReactNode = null;
    if (!im.connected && otherConn) {
      diagBadge = (
        <div style={{ color: "#73d13d", fontWeight: 600, marginBottom: 4 }}>
          🟢 漫游在线：当前已连在「{collectorLabel(otherConn.cid)}」({otherConn.hz.toFixed(0)}Hz)，并非无信号
        </div>
      );
    } else if (!im.connected && vNow != null) {
      if (vNow <= 3.55 || (pNow != null && pNow <= 18)) {
        diagBadge = <div style={{ color: "#ff7875", fontWeight: 600, marginBottom: 4 }}>🔴 掉线归因：所有电脑均未连上，掉线前电压仅 {vNow.toFixed(2)}V，极大概率已没电关机</div>;
      } else {
        diagBadge = <div style={{ color: "#faad14", fontWeight: 600, marginBottom: 4 }}>🟡 掉线归因：所有电脑均未连上，掉线前仍有 {vNow.toFixed(2)}V ({pNow ?? "-"}%)，疑似遮挡/走远/信号弱</div>;
      }
    } else if (im.connected && hist && hist.pts.length >= 3) {
      const tr = analyzeBatteryTrend(hist, vNow, liveIm.battery_charging);
      if (tr.state === "charging") {
        diagBadge = (
          <div style={{ color: "#69b1ff", fontWeight: 600, marginBottom: 4 }}>
            ⚡ 正在充电中：近1h 电压上升 {tr.dv1h >= 0 ? `+${tr.dv1h.toFixed(2)}V` : `${tr.dv1h.toFixed(2)}V`} ({tr.rate1h >= 0 ? `+${tr.rate1h.toFixed(3)}` : tr.rate1h.toFixed(3)}V/h)
          </div>
        );
      } else if (tr.state === "plugged_full") {
        diagBadge = (
          <div style={{ color: "#36cfc9", fontWeight: 600, marginBottom: 4 }}>
            🔌 疑似插电已满：近{tr.dt2h.toFixed(1)}h 稳在高位平台 ({(vNow ?? hist.last_v).toFixed(2)}V，变化 {tr.dv2h >= 0 ? `+${tr.dv2h.toFixed(2)}V` : `${tr.dv2h.toFixed(2)}V`})
          </div>
        );
      } else if (tr.dt2h >= 0.5 && tr.dv1h <= -0.015) {
        diagBadge = (
          <div style={{ color: "#95de64", fontWeight: 500, marginBottom: 4 }}>
            🔋 正常放电使用中：近1h {tr.dv1h.toFixed(2)}V ({tr.rate1h.toFixed(3)}V/h)
          </div>
        );
      }
    }

    const spark = renderBatteryChart(hist, vNow, { W: 440, H: 132, autoScale: true });

    return (
      <div style={{ minWidth: spark ? 450 : 250, fontSize: 12, lineHeight: 1.5 }}>
        <div style={{ fontWeight: 600, marginBottom: 2 }}>
          {im.imu}{im.dog_name ? ` · ${im.dog_name}` : ""}
          {vNow != null ? ` ｜ 🔋 ${pNow ?? "-"}% (${vNow.toFixed(2)}V)` : ""}
        </div>
        {diagBadge}
        {spark}
        <div style={{ color: "#bbb", fontSize: 11 }}>
          {otherConn
            ? `点击可查看诊断大图，或将其从「${collectorLabel(otherConn.cid)}」手动切回本机`
            : c.online && !im.connected && !hasRssi
              ? "点击诊断：实时扫蓝牙查是没电/没信号，还是未自动重连（弹窗内可看大图曲线）"
              : "点击查看该项圈实时蓝牙诊断、电压大图曲线与近期日志"}
        </div>
      </div>
    );
  };
  const [syncData, setSyncData] = useState<SyncStatusResp | null>(null);
  const [onlyPendingSync, setOnlyPendingSync] = useState<boolean>(true);
  const [scanningSync, setScanningSync] = useState<boolean>(false);
  const [dismissedSyncErr, setDismissedSyncErr] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [snapTick, setSnapTick] = useState<number>(() => Date.now());
  const [expandedOutdoor, setExpandedOutdoor] = useState<Record<string, boolean>>({});
  const [previewCam, setPreviewCam] = useState<{ cid: string; label: string; connected: boolean; fps: number; down_sec?: number } | null>(null);
  const [diagTarget, setDiagTarget] = useState<{ cid: string; imu: string; dog?: string } | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagRes, setDiagRes] = useState<ImuDiagResp | null>(null);
  const [handoverBusy, setHandoverBusy] = useState(false);
  const [defaultCamMap, setDefaultCamMap] = useState<Record<string, number>>({
    "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6,
  });
  const [defaultCamEff, setDefaultCamEff] = useState<string | null>(null);
  const [camSwapSaving, setCamSwapSaving] = useState(false);

  const loadDefaultCamMap = async () => {
    try {
      const res = await request.get<unknown, { mapping?: Record<string, number>; effective_from?: string | null }>(
        "/cam-map/default",
        { params: { site: "bolangwang" } },
      );
      if (res?.mapping) setDefaultCamMap(res.mapping);
      setDefaultCamEff(res?.effective_from ?? null);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadDefaultCamMap();
  }, []);

  const recCamForRoom = (room: number): number => {
    for (const [rec, rm] of Object.entries(defaultCamMap)) {
      if (Number(rm) === room) return Number(rec);
    }
    return room;
  };

  const saveDefaultCamMapping = async (nextMap: Record<string, number>, tip: string) => {
    setCamSwapSaving(true);
    try {
      const payloadMap: Record<number, number> = {};
      for (const [k, v] of Object.entries(nextMap)) payloadMap[Number(k)] = Number(v);
      const res = await request.put<
        unknown,
        { mapping: Record<string, number>; effective_from?: string; applied_sessions?: number }
      >("/cam-map/default", {
        site: "bolangwang",
        mapping: payloadMap,
      });
      setDefaultCamMap(res.mapping || nextMap);
      setDefaultCamEff(res.effective_from ?? null);
      const extra = res.applied_sessions ? `（已自动同步今天 ${res.applied_sessions} 场数据）` : "";
      message.success(`${tip}，以后每天新数据自动继承${extra}`);
    } catch (e: unknown) {
      message.error(`保存默认机位失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setCamSwapSaving(false);
    }
  };

  const swapCageCameras = (roomA: number, roomB: number) => {
    const recA = recCamForRoom(roomA);
    const recB = recCamForRoom(roomB);
    const next = { ...defaultCamMap, [String(recA)]: roomB, [String(recB)]: roomA };
    void saveDefaultCamMapping(next, `已对换 笼子${roomA} ↔ 笼子${roomB} 画面`);
  };

  const resetPcCameras = (rooms: number[]) => {
    const next = { ...defaultCamMap };
    for (const r of rooms) next[String(r)] = r;
    void saveDefaultCamMapping(next, `已恢复 笼子${rooms[0]}~${rooms[rooms.length - 1]} 原始机位`);
  };

  const triggerImuHandover = async (imu: string, fromCid: string, toCid: string) => {
    setHandoverBusy(true);
    try {
      const r = await request.post<unknown, { imu: string; from_id: string; to_id: string; hold_sec: number }>("/collector/handover", {
        imu,
        from_collector: fromCid,
        to_collector: toCid,
        hold_sec: 120,
      });
      message.success(`已指令「${collectorLabel(r.from_id || fromCid)}」断开 ${imu.toUpperCase()}，并切回「${collectorLabel(r.to_id)}」（约 3~8 秒内生效，120 秒防抢回）`);
      void load();
      setDiagTarget(null);
    } catch (e) {
      message.error(`切换失败：${String(e)}`);
    } finally {
      setHandoverBusy(false);
    }
  };

  const runImuDiagnose = async (cid: string, imu: string, dog?: string) => {
    setDiagTarget({ cid, imu, dog });
    setDiagLoading(true);
    setDiagRes(null);
    try {
      const r = await request.post<unknown, ImuDiagResp>("/collector/imu-diagnose", {
        collector_id: cid,
        imu_label: imu,
      });
      setDiagRes(r);
    } catch (e) {
      setDiagRes({ ok: false, error: `诊断请求失败：${String(e)}` });
    } finally {
      setDiagLoading(false);
    }
  };

  const load = async () => {
    try {
      const [resp, sresp] = await Promise.all([
        request.get<unknown, HubStatusResp>("/collector/status"),
        request.get<unknown, SyncStatusResp>("/collector/sync-status").catch(() => null),
      ]);
      setData(resp);
      if (sresp) setSyncData(sresp);
    } catch {
      // silent during polling
    }
  };

  const triggerSyncAction = async (action: "scan" | "cleanup" | "copy" | "cleanup_and_copy" | "delete_synced" | "stop_copy", collectorId = "", dayDir = "") => {
    if (action === "scan") setScanningSync(true);
    try {
      await request.post("/collector/sync-action", { action, collector_id: collectorId, day_dir: dayDir });
      if (action === "scan") {
        message.info("正在重新扫描 4 台电脑磁盘容量、缓存与 NAS 字节校验...");
        setTimeout(() => {
          void load();
          setScanningSync(false);
        }, 3500);
      } else {
        const label =
          action === "cleanup"
            ? "清缓存"
            : action === "copy"
              ? "拷到 NAS"
              : action === "delete_synced"
                ? "安全删本地（核对字节）"
                : action === "stop_copy"
                  ? "停止传输"
                  : "清缓存并拷到 NAS";
        message.success(`已加入队列：${collectorLabel(collectorId)} · ${dayDir}（${label}）`);
        void load();
      }
    } catch (e) {
      if (action === "scan") setScanningSync(false);
      message.error(`操作失败：${String(e)}`);
    }
  };

  useEffect(() => {
    setLoading(true);
    void load().finally(() => setLoading(false));
    const t = setInterval(() => void load(), 3000);
    const ts = setInterval(() => setSnapTick(Date.now()), 12000);
    return () => {
      clearInterval(t);
      clearInterval(ts);
    };
  }, []);

  const toggleRoam = async (checked: boolean) => {
    try {
      await request.post("/collector/config", { roam_enabled: checked });
      message.success(checked ? "已开启多机蓝牙智能漫游" : "已暂停智能漫游（各采集机独立运行）");
      void load();
    } catch (e) {
      message.error(String(e));
    }
  };

  const toggleAutoSyncNas = async (checked: boolean) => {
    try {
      await request.post("/collector/config", { auto_sync_nas: checked });
      message.success(
        checked
          ? "已开启自动清缓存传 NAS（零点后自动处理已录完的历史日期，不碰当天录像）"
          : "已关闭自动清缓存传 NAS（仅手动触发）",
      );
      void load();
    } catch (e) {
      message.error(String(e));
    }
  };

  const [restartingIds, setRestartingIds] = useState<Record<string, boolean>>({});

  const triggerCollectorAction = async (collectorId: string, action: "restart" | "stop") => {
    setRestartingIds((prev) => ({ ...prev, [collectorId]: true }));
    try {
      await request.post("/collector/restart", { collector_id: collectorId, action });
      message.success(
        action === "stop"
          ? `已向「${collectorLabel(collectorId)}」下发关闭录制指令，进度和结果会显示在该电脑的卡片上`
          : `已向「${collectorLabel(collectorId)}」下发启动/重启录制指令，进度和结果会显示在该电脑的卡片上`
      );
      void load();
    } catch {
      // 具体原因（如「上一个指令还在执行中」）已由请求拦截器弹出提示
      void load();
    } finally {
      setTimeout(() => {
        setRestartingIds((prev) => ({ ...prev, [collectorId]: false }));
      }, 4000);
    }
  };

  const setPin = async (imu: string, collectorId: string) => {
    try {
      await request.post("/collector/pin", { imu, collector_id: collectorId });
      message.success(collectorId === "auto" ? `${imu} 已恢复自动漫游` : `${imu} 已锁定到 ${collectorLabel(collectorId)}`);
      void load();
    } catch (e) {
      message.error(String(e));
    }
  };

  const collectors = data?.collectors || [];
  const onlineCollectors = collectors.filter((c) => c.online);
  const owners = data?.owners || {};

  // Build unified per-IMU rows across all online/known collectors
  const imuMap = new Map<string, { imu: string; dog_name: string; dog_breed: string; mac: string; reports: Array<{ cid: string; role: string; online: boolean; rec: CollectorImu }> }>();
  for (const c of collectors) {
    for (const im of c.imus || []) {
      const key = im.imu.toLowerCase();
      let entry = imuMap.get(key);
      if (!entry) {
        entry = { imu: key, dog_name: im.dog_name || "", dog_breed: im.dog_breed || "", mac: im.mac || "", reports: [] };
        imuMap.set(key, entry);
      }
      if (!entry.dog_name && im.dog_name) entry.dog_name = im.dog_name;
      if (!entry.dog_breed && im.dog_breed) entry.dog_breed = im.dog_breed;
      if (!entry.mac && im.mac) entry.mac = im.mac;
      entry.reports.push({ cid: c.collector_id, role: c.role, online: c.online, rec: im });
    }
  }
  const imuRows = Array.from(imuMap.values()).sort((a, b) => {
    const na = parseInt(a.imu.replace(/\D/g, ""), 10) || 0;
    const nb = parseInt(b.imu.replace(/\D/g, ""), 10) || 0;
    return na - nb || a.imu.localeCompare(b.imu);
  });

  const totalConnected = collectors.reduce(
    (acc, c) => acc + (c.online ? (c.imus || []).filter((i) => i.connected).length : 0),
    0,
  );

  const thr = data?.thresholds || {
    outdoor_min_rssi: -74,
    strong_rssi: -76,
    low_hz_threshold: 30,
    low_hz_hold_s: 15,
    switch_cooldown_s: 30,
  };

  const downCams: Array<{ cid: string; label: string; down_sec: number }> = [];
  for (const c of onlineCollectors) {
    for (const cam of c.cameras || []) {
      if (!cam.connected) {
        downCams.push({ cid: c.collector_id, label: cam.label, down_sec: Math.round(cam.down_sec || 0) });
      }
    }
  }

  return (
    <Space direction="vertical" style={{ width: "100%" }} size={14}>
      {downCams.length > 0 && (
        <Alert
          type="error"
          showIcon
          message={`相机断联报警（${downCams.length} 路）：${downCams.map((x) => `${x.cid} / ${x.label} (已断 ${x.down_sec}s)`).join("、")}`}
          description="请检查对应采集机的 USB 摄像头连接线是否松动，如长时间未自动重连请现场重新插拔 USB。"
        />
      )}
      <Card
        size="small"
        title={
          <Space size={8}>
            <WifiOutlined />
            <Title level={5} style={{ margin: 0 }}>采集机实时监控 & 多机蓝牙智能漫游</Title>
            <Tag color="blue">每 3 秒自动刷新</Tag>
          </Space>
        }
        extra={
          <Space size={12} wrap>
            <Space size={6}>
              <Text style={{ fontSize: 12 }}>智能漫游调度：</Text>
              <Switch
                checked={data?.roam_enabled ?? true}
                checkedChildren="自动仲裁"
                unCheckedChildren="已暂停"
                onChange={(v) => void toggleRoam(v)}
              />
            </Space>
            <Tooltip title="开启后，每天零点后每小时自动扫描所有采集机，对昨天及之前已录完的日期自动排队执行「清缓存 → 拷到 NAS」（不碰当天正在录制的目录），早上 9 点上班即可直接使用完整数据">
              <Space size={6}>
                <Text style={{ fontSize: 12 }}>自动清缓存传NAS：</Text>
                <Switch
                  checked={data?.auto_sync_nas ?? false}
                  checkedChildren="已开启"
                  unCheckedChildren="已关闭"
                  onChange={(v) => void toggleAutoSyncNas(v)}
                />
              </Space>
            </Tooltip>
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
              立即刷新
            </Button>
          </Space>
        }
      >
        <Space size={10} wrap style={{ marginBottom: 10 }}>
          <Tag color={onlineCollectors.length > 0 ? "green" : "default"} style={{ fontSize: 12, padding: "2px 8px" }}>
            在线采集机：{onlineCollectors.length} / {collectors.length}
          </Tag>
          <Tag color="cyan" style={{ fontSize: 12, padding: "2px 8px" }}>
            已连接项圈：{totalConnected} 个
          </Tag>
          <Tooltip
            title={
              <div style={{ fontSize: 12, lineHeight: 1.6 }}>
                <div>
                  <b>掉帧切换（&lt;{thr.low_hz_threshold}Hz 持续 {thr.low_hz_hold_s}s）</b>：
                  项圈正常约 50Hz。如果狗走远导致采样率连续 {thr.low_hz_hold_s} 秒低于 {thr.low_hz_threshold}Hz，系统会自动把项圈切给信号更好的电脑（如屋里切户外）。
                </div>
                <div style={{ marginTop: 4 }}>
                  <b>防乒乓冷却（{thr.switch_cooldown_s}s）</b>：
                  刚切换完 {thr.switch_cooldown_s} 秒内不再切，防止狗在门口边界时项圈在两台电脑之间反复来回跳。
                </div>
              </div>
            }
          >
            <Tag style={{ fontSize: 12, padding: "2px 8px", cursor: "help" }}>
              掉帧切换：&lt;{thr.low_hz_threshold}Hz 持续 {thr.low_hz_hold_s}s ｜ 防乒乓冷却：{thr.switch_cooldown_s}s{" "}
              <QuestionCircleOutlined style={{ opacity: 0.7 }} />
            </Tag>
          </Tooltip>
          {(() => {
            const hh = syncData?.hourly_health;
            const pcs = hh?.pcs || {};
            const order = ["bolangwang1", "bolangwang2", "bolangwang3", "yingpeng"];
            const entries = order.filter((cid) => pcs[cid]).map((cid) => ({ cid, h: pcs[cid] }));
            if (entries.length === 0) return null;
            const latestFailed = entries.filter(({ h }) => !h.ok);
            const earlierFailed = entries.filter(({ h }) => h.ok && (h.failed_hours_today?.length || 0) > 0);
            const checkedStr = hh?.checked_at ? new Date(hh.checked_at * 1000).toTimeString().slice(0, 8) : "";
            const hourTxt = hh?.target_hour?.slice(11) || "";
            const color = latestFailed.length > 0 ? "red" : earlierFailed.length > 0 ? "gold" : "green";
            const label =
              latestFailed.length > 0
                ? `⚠ ${hourTxt} 落盘异常（${latestFailed.length}/${entries.length} 台失败）`
                : earlierFailed.length > 0
                  ? `✓ ${hourTxt} 落盘正常 ${entries.length}/${entries.length}（今日早些 ${earlierFailed.length} 台曾异常）`
                  : `✓ ${hourTxt} 落盘巡检 ${entries.length}/${entries.length} 正常`;
            const popContent = (
              <div style={{ minWidth: 340, maxWidth: 460 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    巡检时间：{checkedStr || "-"}（每小时 :03 自动检测）
                  </Text>
                  <Button size="small" loading={scanningSync} onClick={() => void triggerSyncAction("scan")}>
                    立即重新检测
                  </Button>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {entries.map(({ cid, h }) => (
                    <div
                      key={cid}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "4px 8px",
                        borderRadius: 4,
                        fontSize: 12,
                        background: h.ok ? "rgba(82,196,26,0.10)" : "rgba(255,77,79,0.14)",
                        border: `1px solid ${h.ok ? "rgba(82,196,26,0.32)" : "rgba(255,77,79,0.45)"}`,
                      }}
                    >
                      <span>
                        <b style={{ color: h.ok ? "#73d13d" : "#ff7875", marginRight: 4 }}>{h.ok ? "✓" : "⚠"}</b>
                        <b>{collectorLabel(cid)}：</b>
                        {h.message}
                      </span>
                      {h.ok && h.failed_hours_today && h.failed_hours_today.length > 0 && (
                        <Tag color="orange" style={{ margin: 0, fontSize: 10 }}>
                          早些异常 {h.failed_hours_today.map((x) => x.hour).join("、")}
                        </Tag>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            );
            return (
              <Popover content={popContent} title={`每小时落盘巡检明细（${hh?.target_hour || ""}）`} trigger={["hover", "click"]} placement="bottomLeft">
                <Tag color={color} style={{ fontSize: 12, padding: "2px 8px", cursor: "pointer", margin: 0 }}>
                  {label}
                  {checkedStr ? ` · ${checkedStr}` : ""}
                </Tag>
              </Popover>
            );
          })()}
        </Space>

        {(() => {
          const hh = syncData?.hourly_health;
          const pcs = hh?.pcs || {};
          const order = ["bolangwang1", "bolangwang2", "bolangwang3", "yingpeng"];
          const entries = order
            .filter((cid) => pcs[cid])
            .map((cid) => ({ cid, h: pcs[cid] }));
          const latestFailed = entries.filter(({ h }) => !h.ok);
          if (latestFailed.length === 0) return null;
          const earlierFailed = entries.filter(({ h }) => h.ok && (h.failed_hours_today?.length || 0) > 0);
          const alertType: "error" | "warning" | "success" =
            latestFailed.length > 0 ? "error" : earlierFailed.length > 0 ? "warning" : "success";
          const checkedStr = hh?.checked_at
            ? new Date(hh.checked_at * 1000).toTimeString().slice(0, 8)
            : "";

          return (
            <Alert
              type={alertType}
              showIcon
              style={{ marginBottom: 12 }}
              message={
                <Space wrap size={8} style={{ width: "100%", justifyContent: "space-between" }}>
                  <Space wrap size={8}>
                    <Text strong>
                      {latestFailed.length > 0
                        ? `每小时落盘巡检告警：${latestFailed.length} 台电脑上一小时异常`
                        : earlierFailed.length > 0
                          ? `上一小时（${hh?.target_hour?.slice(11) || ""}）4 台电脑全部落盘正常（今日早些有 ${earlierFailed.length} 台曾异常）`
                          : `每小时落盘巡检正常：4 台电脑上一小时（${hh?.target_hour?.slice(11) || ""}）均已完整保存`}
                    </Text>
                    {checkedStr && (
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        巡检时间：{checkedStr}（每小时 :03 自动检测）
                      </Text>
                    )}
                  </Space>
                  <Button size="small" loading={scanningSync} onClick={() => void triggerSyncAction("scan")}>
                    立即重新检测
                  </Button>
                </Space>
              }
              description={
                <Space wrap size={[8, 6]} style={{ marginTop: 4 }}>
                  {entries.map(({ cid, h }) => (
                    <span
                      key={cid}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "2px 8px",
                        borderRadius: 4,
                        fontSize: 12,
                        background: h.ok ? "rgba(82,196,26,0.12)" : "rgba(255,77,79,0.16)",
                        border: `1px solid ${h.ok ? "rgba(82,196,26,0.35)" : "rgba(255,77,79,0.45)"}`,
                      }}
                    >
                      <b style={{ color: h.ok ? "#73d13d" : "#ff7875" }}>{h.ok ? "✓" : "⚠"}</b>
                      <b>{collectorLabel(cid)}：</b>
                      <span>{h.message}</span>
                      {h.ok && h.failed_hours_today && h.failed_hours_today.length > 0 && (
                        <Tag color="orange" style={{ margin: "0 0 0 4px", fontSize: 10, lineHeight: "16px" }}>
                          今日早些异常 {h.failed_hours_today.map((x) => x.hour).join("、")}
                        </Tag>
                      )}
                    </span>
                  ))}
                </Space>
              }
            />
          );
        })()}

        {(() => {
          const offlineList = collectors.filter((c) => !c.online);
          if (offlineList.length === 0) return null;
          const fmtAge = (sec: number) => {
            const s = Math.max(0, Math.round(sec));
            if (s < 60) return `${s} 秒`;
            const m = Math.floor(s / 60);
            if (m < 60) return `${m} 分钟`;
            const h = Math.floor(m / 60);
            const rm = m % 60;
            return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`;
          };
          return (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 12 }}
              message={
                <Space size={8} wrap>
                  <Text strong style={{ color: "#ff7875" }}>
                    采集机实时离线告警：{offlineList.length} 台电脑当前已停止 / 离线
                  </Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    （心跳中断超过 30 秒立即触发，无需等整点巡检）
                  </Text>
                </Space>
              }
              description={
                <Space size={[8, 6]} wrap style={{ marginTop: 4 }}>
                  {offlineList.map((c) => {
                    const busy = Boolean(restartingIds[c.collector_id]) || restartInFlight(c.restart_state);
                    return (
                      <span
                        key={c.collector_id}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          padding: "3px 8px",
                          borderRadius: 5,
                          fontSize: 12,
                          background: "rgba(255,77,79,0.16)",
                          border: "1px solid rgba(255,77,79,0.5)",
                        }}
                      >
                        <b style={{ color: "#ff7875" }}>⚠ {collectorLabel(c.collector_id)}</b>
                        <span>已离线 {fmtAge(c.age_sec)}</span>
                        <Button
                          size="small"
                          type="primary"
                          danger
                          loading={busy}
                          style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                          onClick={() => void triggerCollectorAction(c.collector_id, "restart")}
                        >
                          {busy ? "启动中" : "立即启动录制"}
                        </Button>
                        <RestartStatusLine rs={c.restart_state} />
                        {c.tunnel && !c.tunnel.ok && !c.restart_state && (
                          <span style={{ fontSize: 11, color: "#ffa940" }}>远程控制通道不通：{c.tunnel.msg || "按钮可能无效"}</span>
                        )}
                      </span>
                    );
                  })}
                </Space>
              }
            />
          );
        })()}

        {collectors.length === 0 ? (
          <Alert
            type="info"
            message="暂无采集机上报心跳"
            description="在狗场或影棚采集电脑上执行 git pull 后，正常启动 SITE=bolangwang1 ./record_multicam.sh（默认自动向 192.168.2.140 上报心跳，户外电脑用 VIDEO_ONLY=0 SITE=bolangwang3 ./record_multicam.sh）。"
          />
        ) : (
          <Row gutter={[12, 12]}>
            {collectors.map((c) => {
              const connCnt = c.online ? (c.imus || []).filter((i) => i.connected).length : 0;
              return (
                <Col key={c.collector_id} xs={24} md={12} xl={6}>
                  <Card
                    size="small"
                    style={{
                      borderColor: c.online ? "rgba(82,196,26,0.45)" : "rgba(255,77,79,0.65)",
                      opacity: c.online ? 1 : 0.65,
                    }}
                    title={
                      <Space size={6}>
                        <Badge status={c.online ? "processing" : "default"} />
                        <Text strong>{collectorLabel(c.collector_id)}</Text>
                        <Tag color={c.role === "outdoor" ? "purple" : "blue"} style={{ margin: 0, fontSize: 10 }}>
                          {c.role === "outdoor" ? "户外" : "室内"}
                        </Tag>
                      </Space>
                    }
                    extra={
                      <Space size={4}>
                        <Text type="secondary" style={{ fontSize: 11 }}>
                          {c.online ? `${c.age_sec}s前` : `离线 ${Math.round(c.age_sec)}s`}
                        </Text>
                        {(c.restart_state?.status === "error" || c.restart_state?.status === "no_heartbeat") && (
                          <Tooltip title={c.restart_state.message || "操作失败"}>
                            <Tag color="red" style={{ margin: 0, fontSize: 10 }}>
                              {c.restart_state.status === "no_heartbeat" ? "没起来" : "失败"}
                            </Tag>
                          </Tooltip>
                        )}
                        {c.tunnel && !c.tunnel.ok && (
                          <Tooltip
                            title={`远程控制通道不通（启动/关闭按钮暂时无效，录制本身不受影响）：${c.tunnel.msg || ""}。服务器每分钟巡检，会自动清理卡住的旧连接。`}
                          >
                            <Tag color="orange" style={{ margin: 0, fontSize: 10 }}>远控不通</Tag>
                          </Tooltip>
                        )}
                        {c.online && (
                          <Popconfirm
                            title={`关闭「${collectorLabel(c.collector_id)}」的录制？`}
                            description="会立即停止该电脑的录像与蓝牙采集，等需要时再点「启动录制」恢复。"
                            okText="确认关闭"
                            okButtonProps={{ danger: true }}
                            cancelText="取消"
                            onConfirm={() => void triggerCollectorAction(c.collector_id, "stop")}
                          >
                            <Button
                              size="small"
                              danger
                              icon={<PauseCircleOutlined />}
                              loading={
                                (c.restart_state?.status === "pending" || c.restart_state?.status === "running") &&
                                c.restart_state?.action === "stop"
                              }
                              style={{ fontSize: 11, height: 22, padding: "0 6px" }}
                            >
                              {(c.restart_state?.status === "pending" || c.restart_state?.status === "running") &&
                              c.restart_state?.action === "stop"
                                ? "关闭中"
                                : "关闭"}
                            </Button>
                          </Popconfirm>
                        )}
                        <Popconfirm
                          title={`${c.online ? "重启" : "启动"}「${collectorLabel(c.collector_id)}」的录制？`}
                          description={
                            c.role === "indoor"
                              ? "会重新拉起录制进程（约 15 秒恢复），60 秒内户外电脑不会抢占屋内项圈。"
                              : "会重新拉起录制进程（约 15 秒恢复）。"
                          }
                          okText={c.online ? "确认重启" : "确认启动"}
                          cancelText="取消"
                          onConfirm={() => void triggerCollectorAction(c.collector_id, "restart")}
                        >
                          <Button
                            size="small"
                            type={c.online ? "default" : "primary"}
                            icon={<PoweroffOutlined />}
                            loading={
                              !!restartingIds[c.collector_id] ||
                              (restartInFlight(c.restart_state) && c.restart_state?.action !== "stop")
                            }
                            style={{ fontSize: 11, height: 22, padding: "0 6px" }}
                          >
                            {restartInFlight(c.restart_state) && c.restart_state?.action !== "stop"
                              ? "启动中"
                              : c.online
                                ? "重启录制"
                                : "启动录制"}
                          </Button>
                        </Popconfirm>
                      </Space>
                    }
                  >
                    <Space direction="vertical" size={6} style={{ width: "100%" }}>
                      <RestartStatusLine rs={c.restart_state} />
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                        <Popover
                          placement="bottomLeft"
                          trigger={["hover", "click"]}
                          content={(() => {
                            const dks = (syncData?.disks || {})[c.collector_id] || [];
                            if (!dks.length) return <Text type="secondary" style={{ fontSize: 12 }}>暂无硬盘容量数据</Text>;
                            return (
                              <div style={{ width: 256 }}>
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                                  <Text strong style={{ fontSize: 12 }}>💾 硬盘空间</Text>
                                  <Text type="secondary" style={{ fontSize: 10 }}>&lt;80G 或 ≥75% 自动预警</Text>
                                </div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                                  {dks.map((dk) => {
                                    const freeGb = dk.free_bytes / (1024 ** 3);
                                    const totGb = dk.total_bytes / (1024 ** 3);
                                    const pct = Math.min(100, Math.round(dk.used_pct));
                                    const isCrit = dk.used_pct >= 88 || freeGb < 30;
                                    const isWarn = !isCrit && (dk.used_pct >= 75 || freeGb < 80);
                                    const barColor = isCrit ? "#ff4d4f" : isWarn ? "#faad14" : "#52c41a";
                                    return (
                                      <div key={dk.drive}>
                                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", fontSize: 12, marginBottom: 3 }}>
                                          <Space size={5}>
                                            <Text strong style={{ fontSize: 12 }}>{dk.drive}盘</Text>
                                            <Tag color={isCrit ? "red" : isWarn ? "gold" : "green"} style={{ margin: 0, fontSize: 10, lineHeight: "15px", padding: "0 4px" }}>
                                              {pct}%
                                            </Tag>
                                          </Space>
                                          <span>
                                            <Text strong style={{ fontSize: 12, color: barColor }}>剩 {freeGb.toFixed(1)}G</Text>
                                            <Text type="secondary" style={{ fontSize: 11 }}> / {totGb.toFixed(0)}G</Text>
                                          </span>
                                        </div>
                                        <div style={{ height: 7, borderRadius: 4, background: "rgba(255,255,255,0.1)", overflow: "hidden" }}>
                                          <div style={{ width: `${pct}%`, height: "100%", borderRadius: 4, background: barColor, transition: "width 0.3s ease" }} />
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          })()}
                        >
                          <Text type="secondary" style={{ fontSize: 11, cursor: "pointer" }}>
                            主机：{c.hostname || "-"} ｜ {c.online ? `项圈已连 ${connCnt}/${(c.imus || []).length}` : "录制已停止 / 离线"}
                          </Text>
                        </Popover>
                        <Space size={6} wrap>
                          {(() => {
                            const myDelRows = (syncData?.rows || []).filter(
                              (r) =>
                                r.collector_id === c.collector_id &&
                                !r.is_today &&
                                r.nas_status === "synced" &&
                                r.missing_files === 0 &&
                                r.mismatch_files === 0
                            );
                            if (myDelRows.length === 0) return null;
                            const myDelBytes = myDelRows.reduce((acc, r) => acc + (r.total_bytes || 0), 0);
                            return (
                              <Popconfirm
                                title={`安全清理「${c.hostname || c.collector_id}」的 ${myDelRows.length} 个已校验本地目录（释放约 ${fmtBytes(myDelBytes)}）？`}
                                description="仅清理这台电脑上已 100% 同步到 NAS 的历史目录（跳过今天正在录制的目录）；删除前会再次逐文件核对文件名和字节大小，不符自动拦截。"
                                okText="确认清理此电脑"
                                okButtonProps={{ danger: true }}
                                cancelText="取消"
                                onConfirm={() => {
                                  for (const r of myDelRows) void triggerSyncAction("delete_synced", r.collector_id, r.day_dir);
                                }}
                              >
                                <Button
                                  size="small"
                                  danger
                                  icon={<DeleteOutlined />}
                                  style={{ fontSize: 10, height: 20, padding: "0 6px" }}
                                >
                                  清理空间 ({myDelRows.length} · {fmtBytes(myDelBytes)})
                                </Button>
                              </Popconfirm>
                            );
                          })()}
                          {(() => {
                            const hh = syncData?.hourly_health?.pcs?.[c.collector_id];
                            if (!hh) return null;
                            return (
                              <Tooltip
                                title={
                                  <div style={{ fontSize: 12 }}>
                                    <div><b>最近整点：</b>{hh.message}</div>
                                    {hh.failed_hours_today && hh.failed_hours_today.length > 0 && (
                                      <div style={{ color: "#ffa940", marginTop: 4 }}>
                                        今日早些异常时段：{hh.failed_hours_today.map((x) => x.hour).join("、")}
                                      </div>
                                    )}
                                    <div style={{ opacity: 0.7, marginTop: 4 }}>每小时 :03 自动巡检</div>
                                  </div>
                                }
                              >
                                <Tag color={!hh.ok ? "red" : "green"} style={{ margin: 0, fontSize: 10, cursor: "help" }}>
                                  {!hh.ok ? `⚠ ${hh.hour} 异常` : `✓ ${hh.hour} 正常`}
                                </Tag>
                              </Tooltip>
                            );
                          })()}
                          {CAGE_MAP[c.collector_id] && (() => {
                            const rooms = CAGE_MAP[c.collector_id].map((x) => Number(x.cam.replace("cam", "")));
                            const isSwapped = rooms.some((r) => recCamForRoom(r) !== r);
                            const pairs: Array<[number, number]> = [
                              [rooms[0], rooms[1]],
                              [rooms[1], rooms[2]],
                              [rooms[0], rooms[2]],
                            ];
                            return (
                              <Popover
                                trigger="click"
                                placement="bottomRight"
                                title="对换本机摄像头画面（自动继承）"
                                content={
                                  <Space direction="vertical" size={8} style={{ width: 250 }}>
                                    <Text type="secondary" style={{ fontSize: 12 }}>
                                      点一下立即互换对应笼子的画面，并存为默认机位：今日及后续每天新录数据自动继承，无需再手动机位核对。
                                    </Text>
                                    <Space size={6} wrap>
                                      {pairs.map(([a, b]) => (
                                        <Button
                                          key={`${a}-${b}`}
                                          size="small"
                                          loading={camSwapSaving}
                                          onClick={() => swapCageCameras(a, b)}
                                        >
                                          笼子{a} ↔ 笼子{b}
                                        </Button>
                                      ))}
                                    </Space>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                      <Text type="secondary" style={{ fontSize: 11 }}>
                                        {defaultCamEff ? `生效自 ${defaultCamEff}` : "当前为原始机位"}
                                      </Text>
                                      {isSwapped && (
                                        <Button
                                          size="small"
                                          type="link"
                                          style={{ padding: 0, fontSize: 11 }}
                                          loading={camSwapSaving}
                                          onClick={() => resetPcCameras(rooms)}
                                        >
                                          恢复原始
                                        </Button>
                                      )}
                                    </div>
                                  </Space>
                                }
                              >
                                <Button
                                  size="small"
                                  type={isSwapped ? "primary" : "default"}
                                  ghost={isSwapped}
                                  style={{ fontSize: 10, height: 20, padding: "0 6px" }}
                                >
                                  ⇄ {isSwapped ? "已对换画面" : "画面对换"}
                                </Button>
                              </Popover>
                            );
                          })()}
                        </Space>
                      </div>
                      {(() => {
                        const alertDisks = ((syncData?.disks || {})[c.collector_id] || []).filter((dk) => {
                          const freeGb = dk.free_bytes / (1024 ** 3);
                          return dk.used_pct >= 75 || freeGb < 80;
                        });
                        if (alertDisks.length === 0) return null;
                        return (
                        <div style={{ display: "grid", gridTemplateColumns: `repeat(${Math.min(2, alertDisks.length)}, minmax(0, 1fr))`, gap: 6 }}>
                          {alertDisks.map((dk) => {
                            const freeGb = dk.free_bytes / (1024 ** 3);
                            const totGb = dk.total_bytes / (1024 ** 3);
                            const isCrit = dk.used_pct >= 88 || freeGb < 30;
                            const isWarn = !isCrit && (dk.used_pct >= 75 || freeGb < 80);
                            const stroke = isCrit ? "#ff4d4f" : isWarn ? "#faad14" : "#52c41a";
                            return (
                              <div
                                key={dk.drive}
                                style={{
                                  padding: "4px 7px",
                                  borderRadius: 5,
                                  background: isCrit ? "rgba(255,77,79,0.1)" : "rgba(255,255,255,0.03)",
                                  border: `1px solid ${isCrit ? "rgba(255,77,79,0.45)" : "rgba(255,255,255,0.08)"}`,
                                }}
                              >
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                                  <Space size={4}>
                                    <Text strong style={{ fontSize: 11 }}>{dk.drive}盘</Text>
                                    {isCrit && <Tag color="red" style={{ margin: 0, fontSize: 10, lineHeight: "14px", padding: "0 4px" }}>紧张</Tag>}
                                  </Space>
                                  <Text style={{ fontSize: 11, color: isCrit ? "#ff7875" : undefined }}>
                                    剩 {freeGb.toFixed(1)}G / {totGb.toFixed(0)}G
                                  </Text>
                                </div>
                                <Progress
                                  percent={Math.min(100, Math.round(dk.used_pct))}
                                  size="small"
                                  strokeColor={stroke}
                                  showInfo={false}
                                  style={{ margin: "2px 0 0 0", lineHeight: 1 }}
                                />
                              </div>
                            );
                          })}
                        </div>
                        );
                      })()}
                      {CAGE_MAP[c.collector_id] ? (
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
                          {CAGE_MAP[c.collector_id].map((cg) => {
                            const roomNum = Number(cg.cam.replace("cam", ""));
                            const mappedCamLabel = `cam${recCamForRoom(roomNum)}`;
                            const camSwapped = mappedCamLabel !== cg.cam;
                            const cam = (c.cameras || []).find((x) => x.label === mappedCamLabel) || { label: mappedCamLabel, connected: false, fps: 0, down_sec: 0 };
                            const cgImus = cg.imus
                              .map((id) => (c.imus || []).find((x) => x.imu.toLowerCase() === id))
                              .filter((x): x is CollectorImu => Boolean(x));
                            const dogLabel = cgImus.find((x) => x.dog_name)?.dog_name || "";
                            return (
                              <div
                                key={cg.cage}
                                style={{
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: 4,
                                  padding: 6,
                                  borderRadius: 6,
                                  background: "rgba(255,255,255,0.03)",
                                  border: `1px solid ${!c.online ? "rgba(255,255,255,0.08)" : cam.connected ? "rgba(255,255,255,0.1)" : "rgba(255,77,79,0.6)"}`,
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                                  <Text strong style={{ fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                                    {cg.cage}{dogLabel ? ` · ${dogLabel}` : ""}
                                  </Text>
                                  <Tag
                                    color={!c.online ? "default" : cam.connected ? "green" : "red"}
                                    style={{ margin: 0, fontSize: 10, lineHeight: "15px", padding: "0 4px" }}
                                  >
                                    {!c.online ? "已停止" : cam.connected ? `${cam.fps.toFixed(0)}fps` : "断联"}
                                  </Tag>
                                </div>
                                <div
                                  onClick={() => c.online && setPreviewCam({ cid: c.collector_id, ...cam })}
                                  style={{
                                    position: "relative",
                                    borderRadius: 4,
                                    overflow: "hidden",
                                    background: "#0d0d0d",
                                    border: `1px solid ${!c.online ? "rgba(255,255,255,0.08)" : cam.connected ? "rgba(255,255,255,0.14)" : "#ff4d4f"}`,
                                    aspectRatio: "16 / 9",
                                    cursor: c.online ? "pointer" : "default",
                                  }}
                                  title={c.online ? "点击放大查看实时画面" : "录制已停止"}
                                >
                                  {c.online ? (
                                    <SmoothSnapshotImg
                                      src={`/api/v1/collector/snapshot/${encodeURIComponent(c.collector_id)}/${encodeURIComponent(cam.label)}?t=${snapTick}`}
                                      alt={`${c.collector_id}-${cam.label}`}
                                      style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                                    />
                                  ) : (
                                    <div
                                      style={{
                                        position: "absolute",
                                        inset: 0,
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                        fontSize: 11,
                                        color: "var(--sl-text3)",
                                      }}
                                    >
                                      已停止
                                    </div>
                                  )}
                                  <span
                                    style={{
                                      position: "absolute",
                                      left: 3,
                                      top: 2,
                                      fontSize: 10,
                                      padding: "0 4px",
                                      borderRadius: 3,
                                      background: "rgba(0,0,0,0.68)",
                                      color: !c.online ? "rgba(255,255,255,0.45)" : cam.connected ? "#95de64" : "#ff7875",
                                    }}
                                  >
                                    {camSwapped ? `${cam.label} (已对换)` : cam.label}
                                  </span>
                                  {c.online && !cam.connected && (
                                    <div
                                      style={{
                                        position: "absolute",
                                        inset: 0,
                                        background: "rgba(168,7,26,0.72)",
                                        display: "flex",
                                        flexDirection: "column",
                                        alignItems: "center",
                                        justifyContent: "center",
                                        gap: 2,
                                        fontSize: 10,
                                        lineHeight: 1.25,
                                        fontWeight: 600,
                                        color: "#fff",
                                        textAlign: "center",
                                        padding: "0 4px",
                                      }}
                                    >
                                      <div>断联 {fmtDownDur(cam.down_sec)}</div>
                                      <div style={{ fontSize: 9, fontWeight: 500, opacity: 0.92, whiteSpace: "nowrap" }}>
                                        {fmtDownSince(cam.down_sec, c.last_seen)}
                                      </div>
                                    </div>
                                  )}
                                </div>
                                <Space direction="vertical" size={3} style={{ width: "100%" }}>
                                  {cgImus.map((im) => {
                                    const hasRssi = im.rssi != null && im.rssi > -120;
                                    const rb = hasRssi && im.rssi != null ? rssiBadge(im.rssi) : null;
                                    const otherConn = !im.connected ? findOtherConnected(c.collector_id, im.imu) : null;
                                    const liveIm = otherConn ? otherConn.rec : im;
                                    const lowBat = liveIm.battery_pct != null && liveIm.battery_pct <= 20;
                                    const batTrend = analyzeBatteryTrend(batHist[im.imu], liveIm.battery_volts ?? null, liveIm.battery_charging).state;
                                    const batIcon = liveIm.battery_pct != null
                                      ? (lowBat ? "🪫" : batTrend === "charging" ? "⚡" : batTrend === "plugged_full" ? "🔌" : "🔋")
                                      : "";
                                    const batTag = liveIm.battery_pct != null ? `${liveIm.battery_pct}%` : "";
                                    const clr = !c.online
                                      ? "default"
                                      : im.connected
                                        ? lowBat
                                          ? "red"
                                          : im.hz >= 35
                                            ? "green"
                                            : "orange"
                                        : otherConn
                                          ? "geekblue"
                                          : rb
                                            ? rb.color
                                            : "default";
                                    const statusText = !c.online
                                      ? "离线"
                                      : im.connected
                                        ? `${im.hz.toFixed(0)}Hz`
                                        : otherConn
                                          ? (otherConn.isOutdoor ? "在户外" : "在室内")
                                          : rb && im.rssi != null
                                            ? `扫${Math.round(im.rssi)}`
                                            : "无信号";
                                    const tagNode = (
                                      <Tag
                                        key={im.imu}
                                        color={clr}
                                        onClick={() => void runImuDiagnose(c.collector_id, im.imu, im.dog_name)}
                                        style={{
                                          margin: 0,
                                          padding: "0 4px",
                                          fontSize: 10.5,
                                          lineHeight: "20px",
                                          width: "100%",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "space-between",
                                          gap: 3,
                                          whiteSpace: "nowrap",
                                          cursor: "pointer",
                                        }}
                                      >
                                        <span>{im.imu} {statusText}</span>
                                        {batTag && (
                                          <span style={{
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: 0,
                                            fontSize: 10,
                                            fontWeight: lowBat ? 700 : 500,
                                            opacity: lowBat ? 1 : 0.9,
                                            color: lowBat ? "#ff4d4f" : batTrend === "charging" ? "#69b1ff" : batTrend === "plugged_full" ? "#36cfc9" : undefined,
                                          }}>
                                            <span style={{ fontSize: 9, lineHeight: 1, marginRight: -1 }}>{batIcon}</span>
                                            {batTag}
                                          </span>
                                        )}
                                      </Tag>
                                    );
                                    return (
                                      <Tooltip
                                        key={im.imu}
                                        title={renderImuTooltip(c, im, hasRssi)}
                                        overlayStyle={{ maxWidth: 500 }} overlayInnerStyle={{ maxWidth: 500, padding: "10px 12px" }}
                                      >
                                        {tagNode}
                                      </Tooltip>
                                    );
                                  })}
                                </Space>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        (() => {
                          const imuNum = (id: string) => {
                            const m = id.match(/\d+/);
                            return m ? parseInt(m[0], 10) : 9999;
                          };
                          const groupMap = new Map<string, CollectorImu[]>();
                          for (const im of c.imus || []) {
                            const key = (im.dog_name || "").trim() || "未绑定";
                            const arr = groupMap.get(key) || [];
                            arr.push(im);
                            groupMap.set(key, arr);
                          }
                          const dogGroups = Array.from(groupMap.entries())
                            .map(([dog, items]) => {
                              const sorted = [...items].sort((a, b) => imuNum(a.imu) - imuNum(b.imu));
                              const connCnt = c.online ? sorted.filter((x) => x.connected).length : 0;
                              return {
                                dog,
                                items: sorted,
                                connCnt,
                                minNum: sorted.length ? imuNum(sorted[0].imu) : 9999,
                              };
                            })
                            .sort((a, b) => a.minNum - b.minNum);

                          const renderCamBox = (cam: { label: string; connected: boolean; fps: number; down_sec?: number }) => (
                            <div
                              key={cam.label}
                              onClick={() => c.online && setPreviewCam({ cid: c.collector_id, ...cam })}
                              style={{
                                position: "relative",
                                borderRadius: 4,
                                overflow: "hidden",
                                background: "#0d0d0d",
                                border: `1px solid ${!c.online ? "rgba(255,255,255,0.08)" : cam.connected ? "rgba(255,255,255,0.14)" : "#ff4d4f"}`,
                                aspectRatio: "16 / 9",
                                cursor: c.online ? "pointer" : "default",
                              }}
                              title={c.online ? "点击放大查看实时画面（每 12 秒自动刷新）" : "录制已停止"}
                            >
                              {c.online ? (
                                <SmoothSnapshotImg
                                  src={`/api/v1/collector/snapshot/${encodeURIComponent(c.collector_id)}/${encodeURIComponent(cam.label)}?t=${snapTick}`}
                                  alt={`${c.collector_id}-${cam.label}`}
                                  style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                                />
                              ) : (
                                <div
                                  style={{
                                    position: "absolute",
                                    inset: 0,
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    fontSize: 11,
                                    color: "var(--sl-text3)",
                                  }}
                                >
                                  已停止
                                </div>
                              )}
                              <span
                                style={{
                                  position: "absolute",
                                  left: 3,
                                  top: 2,
                                  fontSize: 10,
                                  padding: "0 4px",
                                  borderRadius: 3,
                                  background: "rgba(0,0,0,0.68)",
                                  color: !c.online ? "rgba(255,255,255,0.45)" : cam.connected ? "#95de64" : "#ff7875",
                                }}
                              >
                                {cam.label}
                              </span>
                              <span
                                style={{
                                  position: "absolute",
                                  right: 3,
                                  top: 2,
                                  fontSize: 10,
                                  padding: "0 4px",
                                  borderRadius: 3,
                                  background: "rgba(0,0,0,0.68)",
                                  color: !c.online ? "rgba(255,255,255,0.45)" : cam.connected ? "#95de64" : "#ff7875",
                                }}
                              >
                                {!c.online ? "停止" : cam.connected ? `${cam.fps.toFixed(0)}fps` : "断联"}
                              </span>
                              {c.online && !cam.connected && (
                                <div
                                  style={{
                                    position: "absolute",
                                    inset: 0,
                                    background: "rgba(168,7,26,0.72)",
                                    display: "flex",
                                    flexDirection: "column",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    gap: 2,
                                    fontSize: 10,
                                    lineHeight: 1.25,
                                    fontWeight: 600,
                                    color: "#fff",
                                    textAlign: "center",
                                    padding: "0 4px",
                                  }}
                                >
                                  <div>断联 {fmtDownDur(cam.down_sec)}</div>
                                  <div style={{ fontSize: 9, fontWeight: 500, opacity: 0.92, whiteSpace: "nowrap" }}>
                                    {fmtDownSince(cam.down_sec, c.last_seen)}
                                  </div>
                                </div>
                              )}
                            </div>
                          );

                          const renderDogRow = ({ dog, items, connCnt }: { dog: string; items: CollectorImu[]; connCnt: number }) => {
                            const allConn = c.online && connCnt === items.length && items.length > 0;
                            const someConn = c.online && connCnt > 0;
                            const cageTag = items.map((x) => IMU_TO_CAGE[x.imu.toLowerCase()]).find(Boolean);
                            return (
                              <div
                                key={dog}
                                style={{
                                  padding: "3px 6px",
                                  borderRadius: 5,
                                  background: "rgba(255,255,255,0.025)",
                                  border: `1px solid ${
                                    allConn
                                      ? "rgba(82,196,26,0.38)"
                                      : someConn
                                        ? "rgba(82,196,26,0.22)"
                                        : "rgba(255,255,255,0.08)"
                                  }`,
                                  display: "grid",
                                  gridTemplateColumns: cageTag ? "92px minmax(0, 1fr)" : "48px minmax(0, 1fr)",
                                  alignItems: "center",
                                  gap: 6,
                                }}
                              >
                                <Text
                                  strong
                                  style={{
                                    fontSize: 12,
                                    lineHeight: "20px",
                                    whiteSpace: "nowrap",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                  }}
                                >
                                  {cageTag ? `${cageTag} · ${dog}` : dog}
                                </Text>
                                <div
                                  style={{
                                    display: "grid",
                                    gridTemplateColumns: items.length > 1 ? "repeat(2, minmax(0, 1fr))" : "1fr",
                                    gap: 4,
                                  }}
                                >
                                  {items.map((im) => {
                                    const hasRssi = im.rssi != null && im.rssi > -120;
                                    const rb = hasRssi && im.rssi != null ? rssiBadge(im.rssi) : null;
                                    const otherConn = !im.connected ? findOtherConnected(c.collector_id, im.imu) : null;
                                    const liveIm = otherConn ? otherConn.rec : im;
                                    const lowBat = liveIm.battery_pct != null && liveIm.battery_pct <= 20;
                                    const batTrend = analyzeBatteryTrend(batHist[im.imu], liveIm.battery_volts ?? null, liveIm.battery_charging).state;
                                    const batIcon = liveIm.battery_pct != null
                                      ? (lowBat ? "🪫" : batTrend === "charging" ? "⚡" : batTrend === "plugged_full" ? "🔌" : "🔋")
                                      : "";
                                    const batTag = liveIm.battery_pct != null ? `${liveIm.battery_pct}%` : "";
                                    const clr = !c.online
                                      ? "default"
                                      : im.connected
                                        ? lowBat
                                          ? "red"
                                          : im.hz >= 35
                                            ? "green"
                                            : "orange"
                                        : otherConn
                                          ? "geekblue"
                                          : rb
                                            ? rb.color
                                            : "default";
                                    const statusText = !c.online
                                      ? "离线"
                                      : im.connected
                                        ? `${im.hz.toFixed(0)}Hz`
                                        : otherConn
                                          ? (otherConn.isOutdoor ? "在户外" : "在室内")
                                          : rb && im.rssi != null
                                            ? `扫${Math.round(im.rssi)}`
                                            : "无信号";
                                    const tagNode = (
                                      <Tag
                                        key={im.imu}
                                        color={clr}
                                        onClick={() => void runImuDiagnose(c.collector_id, im.imu, im.dog_name)}
                                        style={{
                                          margin: 0,
                                          padding: "0 6px",
                                          fontSize: 11,
                                          lineHeight: "20px",
                                          width: "100%",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "space-between",
                                          gap: 4,
                                          whiteSpace: "nowrap",
                                          cursor: "pointer",
                                        }}
                                      >
                                        <span>{im.imu} {statusText}</span>
                                        {batTag && (
                                          <span style={{
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: 0,
                                            fontSize: 10,
                                            fontWeight: lowBat ? 700 : 500,
                                            opacity: lowBat ? 1 : 0.9,
                                            color: lowBat ? "#ff4d4f" : batTrend === "charging" ? "#69b1ff" : batTrend === "plugged_full" ? "#36cfc9" : undefined,
                                          }}>
                                            <span style={{ fontSize: 9, lineHeight: 1, marginRight: -1 }}>{batIcon}</span>
                                            {batTag}
                                          </span>
                                        )}
                                      </Tag>
                                    );
                                    return (
                                      <Tooltip
                                        key={im.imu}
                                        title={renderImuTooltip(c, im, hasRssi)}
                                        overlayStyle={{ maxWidth: 500 }} overlayInnerStyle={{ maxWidth: 500, padding: "10px 12px" }}
                                      >
                                        {tagNode}
                                      </Tooltip>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          };

                          const isOutdoorCompact = c.role === "outdoor" && (c.cameras?.length || 0) <= 1;
                          if (isOutdoorCompact) {
                            const activeGroups = dogGroups.filter((g) => g.connCnt > 0);
                            const idleGroups = dogGroups.filter((g) => g.connCnt === 0);
                            const idleImuCnt = idleGroups.reduce((acc, g) => acc + g.items.length, 0);
                            const isExp = Boolean(expandedOutdoor[c.collector_id]);
                            return (
                              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 1fr)", gap: 8, alignItems: "stretch" }}>
                                  <div>{c.cameras?.[0] && renderCamBox(c.cameras[0])}</div>
                                  <div
                                    style={{
                                      display: "flex",
                                      flexDirection: "column",
                                      justifyContent: "space-between",
                                      padding: "6px 8px",
                                      borderRadius: 6,
                                      background: "rgba(255,255,255,0.025)",
                                      border: "1px solid rgba(255,255,255,0.08)",
                                      gap: 6,
                                    }}
                                  >
                                    <div style={{ fontSize: 11, color: activeGroups.length > 0 ? "#95de64" : "rgba(255,255,255,0.5)" }}>
                                      {activeGroups.length > 0
                                        ? `户外活跃：${activeGroups.map((g) => g.dog).join("、")}`
                                        : "当前户外暂无已连项圈（狗均在室内）"}
                                    </div>
                                    {idleImuCnt > 0 && (
                                      <Button
                                        size="small"
                                        type="dashed"
                                        block
                                        style={{ fontSize: 11 }}
                                        onClick={() =>
                                          setExpandedOutdoor((prev) => ({ ...prev, [c.collector_id]: !prev[c.collector_id] }))
                                        }
                                      >
                                        {isExp ? "收起未连项圈 ▴" : `展开其余 ${idleImuCnt} 个待命项圈 ▾`}
                                      </Button>
                                    )}
                                  </div>
                                </div>
                                {activeGroups.length > 0 && (
                                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                    {activeGroups.map(renderDogRow)}
                                  </div>
                                )}
                                {isExp && idleGroups.length > 0 && (
                                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                    {idleGroups.map(renderDogRow)}
                                  </div>
                                )}
                              </div>
                            );
                          }

                          return (
                            <>
                              {c.cameras && c.cameras.length > 0 && (
                                <div style={{ display: "grid", gridTemplateColumns: `repeat(${Math.min(3, c.cameras.length)}, 1fr)`, gap: 6 }}>
                                  {c.cameras.map(renderCamBox)}
                                </div>
                              )}
                              {dogGroups.length > 0 && (
                                <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 2 }}>
                                  {dogGroups.map(renderDogRow)}
                                </div>
                              )}
                            </>
                          );
                        })()
                      )}
                    </Space>
                  </Card>
                </Col>
              );
            })}
          </Row>
        )}
      </Card>

      {(() => {
        const allSyncRows = syncData?.rows || [];
        const cleanJobByRow = new Map<string, SyncJob>();
        const copyJobByRow = new Map<string, SyncJob>();
        for (const j of syncData?.jobs || []) {
          if (!j.row_key || !j.lane) continue;
          (j.lane === "cleanup" ? cleanJobByRow : copyJobByRow).set(j.row_key, j);
        }
        const isBusy = (j?: SyncJob) => j?.status === "pending" || j?.status === "running";
        const laneStats = (cid: string, lane: string) => {
          const js = (syncData?.jobs || []).filter((j) => j.collector_id === cid && j.lane === lane);
          return {
            running: js.find((j) => j.status === "running"),
            pending: js.filter((j) => j.status === "pending").length,
          };
        };
        const pastRows = allSyncRows.filter((r) => !r.is_today);
        const pendingCleanRows = pastRows.filter((r) => !r.cache_clean && !isBusy(cleanJobByRow.get(r.key)));
        const pendingCopyRows = pastRows.filter(
          (r) => (r.missing_files > 0 || r.mismatch_files > 0) && !isBusy(copyJobByRow.get(r.key))
        );
        const deletableSyncedRows = pastRows.filter(
          (r) =>
            r.nas_status === "synced" &&
            r.missing_files === 0 &&
            r.mismatch_files === 0 &&
            !isBusy(cleanJobByRow.get(r.key)) &&
            !isBusy(copyJobByRow.get(r.key))
        );
        const deletableTotalBytes = deletableSyncedRows.reduce((acc, r) => acc + (r.total_bytes || 0), 0);
        const displayRows = onlyPendingSync
          ? allSyncRows.filter(
              (r) =>
                !r.is_today &&
                (!r.cache_clean ||
                  r.missing_files > 0 ||
                  r.mismatch_files > 0 ||
                  isBusy(cleanJobByRow.get(r.key)) ||
                  isBusy(copyJobByRow.get(r.key)))
            )
          : allSyncRows;

        return (
          <Card
            size="small"
            title={
              <Space size={8} wrap>
                <HddOutlined />
                <span>每日数据缓存清理 &amp; NAS 同步校验</span>
                <Tag color={pendingCleanRows.length > 0 ? "orange" : "green"} style={{ margin: 0, fontSize: 11 }}>
                  {pendingCleanRows.length > 0 ? `待清缓存 ${pendingCleanRows.length} 项` : "往日缓存已全清"}
                </Tag>
                <Tag color={pendingCopyRows.length > 0 ? "red" : "green"} style={{ margin: 0, fontSize: 11 }}>
                  {pendingCopyRows.length > 0 ? `待同步/有遗漏 ${pendingCopyRows.length} 项` : "往日已全部同步 NAS"}
                </Tag>
                {syncData?.scanned_at ? (
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    上次检测：{fmtTs(syncData.scanned_at)}
                  </Text>
                ) : null}
              </Space>
            }
            extra={
              <Space size={8} wrap>
                <Checkbox checked={onlyPendingSync} onChange={(e) => setOnlyPendingSync(e.target.checked)}>
                  <span style={{ fontSize: 12 }}>只看待处理</span>
                </Checkbox>
                {pendingCleanRows.length > 0 && (
                  <Popconfirm
                    title={`一键清理全部 ${pendingCleanRows.length} 个往日目录的缓存？`}
                    description="会自动跳过今日正在录制的目录，只删各机冗余中间文件。"
                    okText="确认全部清理"
                    cancelText="取消"
                    onConfirm={() => {
                      for (const r of pendingCleanRows) void triggerSyncAction("cleanup", r.collector_id, r.day_dir);
                    }}
                  >
                    <Button size="small" icon={<ClearOutlined />}>
                      一键全部清缓存 ({pendingCleanRows.length})
                    </Button>
                  </Popconfirm>
                )}
                {pendingCopyRows.length > 0 && (
                  <Popconfirm
                    title={`一键同步全部 ${pendingCopyRows.length} 个待同步目录到 NAS？`}
                    description="逐文件精确字节校验，自动跳过已完整同步的文件，只补传遗漏或损坏文件。"
                    okText="确认全部同步"
                    cancelText="取消"
                    onConfirm={() => {
                      for (const r of pendingCopyRows) void triggerSyncAction("copy", r.collector_id, r.day_dir);
                    }}
                  >
                    <Button size="small" type="primary" icon={<CloudUploadOutlined />}>
                      一键全部拷到 NAS ({pendingCopyRows.length})
                    </Button>
                  </Popconfirm>
                )}
                {deletableSyncedRows.length > 0 && (
                  <Popconfirm
                    title={`安全删除全部 ${deletableSyncedRows.length} 个已完整同步的本地历史目录（释放约 ${fmtBytes(deletableTotalBytes)}）？`}
                    description="删除前会对每个目录再次实时逐文件核对「文件名 + 精确字节大小」与 NAS 100% 一致，只要有任何遗漏或字节不符会自动拦截不删。"
                    okText="确认安全删除"
                    okButtonProps={{ danger: true }}
                    cancelText="取消"
                    onConfirm={() => {
                      for (const r of deletableSyncedRows) void triggerSyncAction("delete_synced", r.collector_id, r.day_dir);
                    }}
                  >
                    <Button size="small" danger icon={<DeleteOutlined />}>
                      一键删已校验本地 ({deletableSyncedRows.length})
                    </Button>
                  </Popconfirm>
                )}
                <Button
                  size="small"
                  icon={<ReloadOutlined />}
                  loading={scanningSync}
                  onClick={() => void triggerSyncAction("scan")}
                >
                  重新检测
                </Button>
              </Space>
            }
          >
            {(() => {
              const errText = Object.entries(syncData?.errors || {})
                .map(([k, v]) => `${collectorLabel(k)}: ${v}`)
                .join(" ｜ ");
              if (!errText || errText === dismissedSyncErr) return null;
              return (
                <Alert
                  type="warning"
                  showIcon
                  closable
                  onClose={() => setDismissedSyncErr(errText)}
                  style={{ marginBottom: 8 }}
                  message={errText}
                />
              );
            })()}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                gap: 8,
                marginBottom: 10,
              }}
            >
              {["bolangwang1", "bolangwang2", "bolangwang3", "yingpeng"].map((cid) => {
                const cl = laneStats(cid, "cleanup");
                const cp = laneStats(cid, "copy");
                const laneTag = (st: { running?: SyncJob; pending: number }, name: string) => (
                  <div style={{ fontSize: 11, lineHeight: "18px" }}>
                    <Text type="secondary" style={{ fontSize: 11 }}>{name}：</Text>
                    {st.running ? (
                      <Text style={{ fontSize: 11, color: "#69b1ff" }}>
                        进行中 {st.running.day_dir.replace(/_(bolangwang|yingpeng)$/, "")}
                        {name === "传输" && st.running.speed_bps ? ` · ${fmtSpeed(st.running.speed_bps)}` : ""}
                      </Text>
                    ) : (
                      <Text type="secondary" style={{ fontSize: 11 }}>空闲</Text>
                    )}
                    {st.pending > 0 && (
                      <Text style={{ fontSize: 11, color: "#faad14" }}>，排队 {st.pending} 个</Text>
                    )}
                  </div>
                );
                return (
                  <div
                    key={cid}
                    style={{
                      padding: "6px 8px",
                      borderRadius: 6,
                      background: "rgba(255,255,255,0.03)",
                      border: "1px solid rgba(255,255,255,0.08)",
                    }}
                  >
                    <Tag color={collectorColor(cid)} style={{ margin: "0 0 4px 0", fontSize: 11 }}>
                      {collectorLabel(cid)}
                    </Tag>
                    {laneTag(cl, "清缓存")}
                    {laneTag(cp, "传输")}
                  </div>
                );
              })}
            </div>
            <Text type="secondary" style={{ fontSize: 11, display: "block", marginBottom: 6 }}>
              排队规则：每台电脑同一时间最多 1 个清缓存 + 1 个传输，多点的按点击先后自动排队；4 台电脑之间互不影响，可同时进行。
            </Text>
            <Table
              rowKey="key"
              size="small"
              pagination={{ pageSize: 12, hideOnSinglePage: true }}
              locale={{ emptyText: onlyPendingSync ? "所有往日数据均已清缓存并完整同步到 NAS" : "暂无扫描记录，请点击右上角「重新检测」" }}
              dataSource={displayRows}
              columns={[
                {
                  title: "日期目录",
                  dataIndex: "day_dir",
                  width: 215,
                  render: (v: string, r: SyncDayRow) => (
                    <Space size={6}>
                      <Text strong style={{ fontSize: 12 }}>{v}</Text>
                      {r.is_today && <Tag color="blue" style={{ margin: 0, fontSize: 10 }}>今日录制中</Tag>}
                    </Space>
                  ),
                },
                {
                  title: "采集电脑",
                  width: 175,
                  render: (_, r: SyncDayRow) => (
                    <Tag color={collectorColor(r.collector_id)} style={{ margin: 0 }}>
                      {collectorLabel(r.collector_id)}
                    </Tag>
                  ),
                },
                {
                  title: "有效数据",
                  width: 135,
                  render: (_, r: SyncDayRow) => (
                    <Text style={{ fontSize: 12 }}>
                      {r.keep_files} 个 · {fmtBytes(r.keep_bytes)}
                    </Text>
                  ),
                },
                {
                  title: "缓存状态",
                  width: 190,
                  render: (_, r: SyncDayRow) => {
                    const cj = cleanJobByRow.get(r.key);
                    if (cj?.status === "pending") {
                      return (
                        <Tag color="gold" style={{ margin: 0 }}>
                          {(cj.queue_pos || 0) > 0 ? `清缓存排队中（前面 ${cj.queue_pos} 个）` : "清缓存排队中"}
                        </Tag>
                      );
                    }
                    if (cj?.status === "running") {
                      return (
                        <div style={{ minWidth: 150 }}>
                          <Progress percent={cj.percent || 0} size="small" status="active" />
                          <Text type="secondary" style={{ fontSize: 11 }}>{cj.message}</Text>
                        </div>
                      );
                    }
                    return (
                      <Space direction="vertical" size={1}>
                        {r.cache_clean ? (
                          <Tag color="green" style={{ margin: 0 }}>已清理</Tag>
                        ) : (
                          <Tag color="orange" style={{ margin: 0 }}>
                            待清 {r.cache_files} 个 ({fmtBytes(r.cache_bytes)})
                          </Tag>
                        )}
                        {cj?.status === "error" && (
                          <Text type="danger" style={{ fontSize: 11 }}>{cj.message}</Text>
                        )}
                      </Space>
                    );
                  },
                },
                {
                  title: "NAS 同步与完整性校验",
                  render: (_, r: SyncDayRow) => {
                    const job = copyJobByRow.get(r.key);
                    if (job?.status === "pending") {
                      return (
                        <Space size={4} wrap>
                          <Tag color="gold" style={{ margin: 0 }}>
                            {(job.queue_pos || 0) > 0 ? `传输排队中（前面 ${job.queue_pos} 个）` : "传输排队中，马上开始"}
                          </Tag>
                          <Text type="secondary" style={{ fontSize: 11 }}>
                            {r.synced_files}/{r.keep_files} 已在 NAS
                          </Text>
                        </Space>
                      );
                    }
                    if (job?.status === "running") {
                      const isCopy = (job.need_bytes || 0) > 0;
                      return (
                        <div style={{ minWidth: 260 }}>
                          <Progress percent={job.percent || 0} size="small" status="active" />
                          {isCopy ? (
                            <Space size={6} wrap style={{ marginTop: 2 }}>
                              <Tag color={speedColor(job.speed_bps)} style={{ margin: 0, fontSize: 11 }}>
                                {fmtSpeed(job.speed_bps)}
                                {speedLabel(job.speed_bps) ? ` · ${speedLabel(job.speed_bps)}` : ""}
                              </Tag>
                              <Text style={{ fontSize: 11 }}>剩余约 {fmtEta(job.eta_s)}</Text>
                              <Text type="secondary" style={{ fontSize: 11 }}>
                                {fmtBytes(job.copied_bytes || 0)} / {fmtBytes(job.need_bytes || 0)} · 文件 {job.copied_files || 0}/{job.need_files || 0}
                              </Text>
                            </Space>
                          ) : (
                            <Text type="secondary" style={{ fontSize: 11 }}>{job.message}</Text>
                          )}
                        </div>
                      );
                    }
                    return (
                      <Space direction="vertical" size={2}>
                        <Space size={4} wrap>
                          {r.is_today ? (
                            <Tag color="blue" style={{ margin: 0 }}>录制中（次日再归档）</Tag>
                          ) : r.nas_status === "synced" ? (
                            <Tag color="green" style={{ margin: 0 }}>
                              已完整同步 ({r.synced_files}/{r.keep_files})
                            </Tag>
                          ) : (
                            <>
                              {r.mismatch_files > 0 && (
                                <Tooltip title={`大小不符（可能传输中断损坏）: ${(r.mismatch_sample || []).join(", ")}`}>
                                  <Tag color="red" style={{ margin: 0 }}>
                                    损坏/大小不符 {r.mismatch_files} 个
                                  </Tag>
                                </Tooltip>
                              )}
                              {r.missing_files > 0 && (
                                <Tooltip title={`NAS 缺失文件: ${(r.missing_sample || []).join(", ")}`}>
                                  <Tag color={r.synced_files > 0 ? "gold" : "default"} style={{ margin: 0 }}>
                                    {r.synced_files > 0
                                      ? `遗漏 ${r.missing_files} 个 (${r.synced_files}/${r.keep_files})`
                                      : `未拷到 NAS (0/${r.keep_files})`}
                                  </Tag>
                                </Tooltip>
                              )}
                            </>
                          )}
                        </Space>
                        {job && job.status === "error" && (
                          <Text type="danger" style={{ fontSize: 11 }}>{job.message}</Text>
                        )}
                        {job && job.status === "done" && (
                          <Text type="secondary" style={{ fontSize: 11 }}>{job.message}</Text>
                        )}
                      </Space>
                    );
                  },
                },
                {
                  title: "操作",
                  width: 315,
                  render: (_, r: SyncDayRow) => {
                    const cleanBusy = isBusy(cleanJobByRow.get(r.key));
                    const copyBusy = isBusy(copyJobByRow.get(r.key));
                    const needCopy = r.missing_files > 0 || r.mismatch_files > 0;
                    const canSafeDelete =
                      !r.is_today &&
                      r.nas_status === "synced" &&
                      r.missing_files === 0 &&
                      r.mismatch_files === 0 &&
                      !cleanBusy &&
                      !copyBusy;
                    if (r.is_today) {
                      return <Text type="secondary" style={{ fontSize: 11 }}>录制进行中</Text>;
                    }
                    const delBtn = (
                      <Button
                        size="small"
                        danger
                        icon={<DeleteOutlined />}
                        disabled={!canSafeDelete}
                      >
                        删本地
                      </Button>
                    );
                    return (
                      <Space size={4} wrap>
                        <Popconfirm
                          title={`清理 ${collectorLabel(r.collector_id)} · ${r.day_dir} 的冗余缓存？`}
                          okText="确认清理"
                          cancelText="取消"
                          disabled={r.cache_clean || cleanBusy}
                          onConfirm={() => void triggerSyncAction("cleanup", r.collector_id, r.day_dir)}
                        >
                          <Button size="small" icon={<ClearOutlined />} disabled={r.cache_clean || cleanBusy}>
                            清缓存
                          </Button>
                        </Popconfirm>
                        {copyBusy ? (
                          <Popconfirm
                            title={`停止 ${collectorLabel(r.collector_id)} · ${r.day_dir} 的 NAS 传输？`}
                            description="会立即中断当前文件传输并清理未完成的 .part 文件，已传完的文件会保留，后续可随时点「补传遗漏」继续。"
                            okText="确认停止"
                            okButtonProps={{ danger: true }}
                            cancelText="取消"
                            onConfirm={() => void triggerSyncAction("stop_copy", r.collector_id, r.day_dir)}
                          >
                            <Button size="small" danger>
                              停止传输
                            </Button>
                          </Popconfirm>
                        ) : (
                          <Button
                            size="small"
                            type={needCopy ? "primary" : "default"}
                            icon={<CloudUploadOutlined />}
                            disabled={!needCopy}
                            onClick={() => void triggerSyncAction("copy", r.collector_id, r.day_dir)}
                          >
                            {r.mismatch_files > 0 ? "重传损坏" : r.synced_files > 0 && needCopy ? "补传遗漏" : "拷到 NAS"}
                          </Button>
                        )}
                        {!r.cache_clean && needCopy && (
                          <Popconfirm
                            title={`一键清理缓存并拷到 NAS（${r.day_dir}）？`}
                            description="先排进清缓存队列，清完自动排进传输队列。"
                            okText="确认执行"
                            cancelText="取消"
                            disabled={cleanBusy || copyBusy}
                            onConfirm={() => void triggerSyncAction("cleanup_and_copy", r.collector_id, r.day_dir)}
                          >
                            <Button size="small" disabled={cleanBusy || copyBusy}>
                              清+拷
                            </Button>
                          </Popconfirm>
                        )}
                        {canSafeDelete ? (
                          <Popconfirm
                            title={`安全删除本地目录「${r.day_dir}」（释放 ${fmtBytes(r.total_bytes)}）？`}
                            description={`NAS 已存在全部 ${r.synced_files}/${r.keep_files} 个文件且字节完全一致。删除前将再次逐文件二次核对文件名与字节大小，任何不一致会自动拦截不删。`}
                            okText="确认删除本地"
                            okButtonProps={{ danger: true }}
                            cancelText="取消"
                            onConfirm={() => void triggerSyncAction("delete_synced", r.collector_id, r.day_dir)}
                          >
                            {delBtn}
                          </Popconfirm>
                        ) : (
                          <Tooltip
                            title={
                              needCopy
                                ? `尚有 ${r.missing_files} 个未拷 / ${r.mismatch_files} 个字节大小不符（疑似损坏），禁止删除！请先拷到 NAS 并校验通过`
                                : "任务执行中或目录为空"
                            }
                          >
                            <span>{delBtn}</span>
                          </Tooltip>
                        )}
                      </Space>
                    );
                  },
                },
              ]}
            />
          </Card>
        );
      })()}

      {imuRows.length > 0 && (
        <Card size="small" title="项圈实时归属与漫游仲裁">
          <Table
            rowKey="imu"
            size="small"
            pagination={false}
            dataSource={imuRows}
            columns={[
              {
                title: "项圈 / 狗名 / 品种",
                width: 215,
                render: (_, r) => (
                  <Space size={6}>
                    <Tag color="blue" style={{ margin: 0, fontWeight: 600 }}>{r.imu.toUpperCase()}</Tag>
                    <Text strong>{r.dog_name || "-"}</Text>
                    {r.dog_breed && <Text type="secondary" style={{ fontSize: 11 }}>{r.dog_breed}</Text>}
                  </Space>
                ),
              },
              {
                title: "当前归属",
                width: 190,
                render: (_, r) => {
                  const ov = owners[r.imu];
                  if (!ov?.owner) return <Text type="secondary">未分配</Text>;
                  return (
                    <Space size={4}>
                      <Tag color={collectorColor(ov.owner)} style={{ margin: 0 }}>{collectorLabel(ov.owner)}</Tag>
                      {ov.pin && <Tag color="gold" style={{ margin: 0, fontSize: 10 }}>锁定</Tag>}
                    </Space>
                  );
                },
              },
              {
                title: "仲裁原因",
                width: 220,
                render: (_, r) => <Text style={{ fontSize: 12 }}>{owners[r.imu]?.reason || "-"}</Text>,
              },
              {
                title: "各采集机实时信号",
                render: (_, r) => (
                  <Space size={6} wrap>
                    {r.reports.map((rep) => {
                      const rb = rep.rec.rssi != null ? rssiBadge(rep.rec.rssi) : null;
                      const clr = !rep.online
                        ? "default"
                        : rep.rec.connected
                          ? rep.rec.hz >= 35
                            ? "green"
                            : "orange"
                          : rb
                            ? rb.color
                            : "default";
                      return (
                        <Tag key={rep.cid} color={clr} style={{ margin: 0, fontSize: 11 }}>
                          {collectorLabel(rep.cid)}:{" "}
                          {rep.rec.connected
                            ? `已连 ${rep.rec.hz.toFixed(1)}Hz`
                            : rb && rep.rec.rssi != null
                              ? `扫 ${Math.round(rep.rec.rssi)} ${rb.text}`
                              : "无信号"}
                        </Tag>
                      );
                    })}
                  </Space>
                ),
              },
              {
                title: "人工干预",
                width: 210,
                render: (_, r) => {
                  const pinVal = owners[r.imu]?.pin || "auto";
                  const opts = [
                    { label: "自动漫游", value: "auto" },
                    ...r.reports.map((rep) => ({ label: `锁定到 ${collectorLabel(rep.cid)}`, value: rep.cid })),
                  ];
                  return (
                    <Select
                      size="small"
                      style={{ width: 195 }}
                      value={pinVal}
                      options={opts}
                      onChange={(v) => void setPin(r.imu, v)}
                    />
                  );
                },
              },
            ]}
          />
        </Card>
      )}

      {(data?.events?.length ?? 0) > 0 && (
        <Card size="small" title="最近漫游切换日志">
          <Table
            rowKey={(r, idx) => `${r.ts}-${r.imu}-${idx}`}
            size="small"
            pagination={{ pageSize: 10 }}
            dataSource={data?.events || []}
            columns={[
              { title: "时间", width: 95, render: (_, r) => fmtTs(r.ts) },
              { title: "项圈", width: 85, render: (_, r) => <Tag color="blue" style={{ margin: 0 }}>{r.imu.toUpperCase()}</Tag> },
              {
                title: "归属变化",
                width: 430,
                render: (_, r) => (
                  <Space size={4}>
                    {r.from_id ? (
                      <Tag color={collectorColor(r.from_id)} style={{ margin: 0 }}>
                        {collectorLabel(r.from_id)} · {collectorRoleText(r.from_id, collectors)}
                      </Tag>
                    ) : (
                      <Text type="secondary">初始</Text>
                    )}
                    <span>→</span>
                    <Tag color={collectorColor(r.to_id)} style={{ margin: 0 }}>
                      {collectorLabel(r.to_id)} · {collectorRoleText(r.to_id, collectors)}
                    </Tag>
                  </Space>
                ),
              },
              {
                title: "原因",
                dataIndex: "reason",
                render: (v: string) => renderLogReason(v, collectors),
              },
            ]}
          />
        </Card>
      )}
      <Modal
        open={!!previewCam}
        width={680}
        footer={null}
        title={
          previewCam ? (
            <Space size={8}>
              <CameraOutlined />
              <span>{collectorLabel(previewCam.cid)} · {previewCam.label} 实时画面预览</span>
              <Tag color={previewCam.connected ? "green" : "red"} style={{ margin: 0 }}>
                {previewCam.connected ? `正常 ${previewCam.fps.toFixed(0)}fps` : `断联 ${fmtDownDur(previewCam.down_sec)} · ${fmtDownSince(previewCam.down_sec)} 起（请检查 USB）`}
              </Tag>
            </Space>
          ) : ""
        }
        onCancel={() => setPreviewCam(null)}
      >
        {previewCam && (
          <div style={{ textAlign: "center" }}>
            <div style={{ position: "relative" }}>
              <SmoothSnapshotImg
                src={`/api/v1/collector/snapshot/${encodeURIComponent(previewCam.cid)}/${encodeURIComponent(previewCam.label)}?t=${snapTick}`}
                alt={previewCam.label}
                style={{ width: "100%", borderRadius: 6, background: "#000", display: "block" }}
              />
            </div>
            <div style={{ marginTop: 8, fontSize: 12, color: "var(--sl-text2)" }}>
              画面每 12 秒自动刷新一次，可用于远程核查镜头是否歪斜、遮挡或 USB 松动断联。
            </div>
          </div>
        )}
      </Modal>
      <Modal
        open={!!diagTarget}
        width={680}
        onCancel={() => setDiagTarget(null)}
        title={
          diagTarget ? (
            <Space size={8}>
              <span>🔍 项圈实时诊断：{diagTarget.imu.toUpperCase()}</span>
              {diagTarget.dog && <Tag color="blue" style={{ margin: 0 }}>{diagTarget.dog}</Tag>}
              <Text type="secondary" style={{ fontSize: 12 }}>（{collectorLabel(diagTarget.cid)}）</Text>
            </Space>
          ) : ""
        }
        footer={
          <Space wrap>
            {diagTarget && (() => {
              const curCol = collectors.find((x) => x.collector_id === diagTarget.cid);
              const isOutdoor = curCol?.role === "outdoor" || diagTarget.cid === "bolangwang3";
              const curRec = (curCol?.imus || []).find((x) => x.imu.toLowerCase() === diagTarget.imu.toLowerCase());
              const isConnHere = !!curRec?.connected;
              const otherConn = collectors.find(
                (x) =>
                  x.collector_id !== diagTarget.cid &&
                  (x.imus || []).some((m) => m.imu.toLowerCase() === diagTarget.imu.toLowerCase() && m.connected),
              );
              if (isOutdoor && isConnHere) {
                return (
                  <Button
                    danger
                    type="primary"
                    loading={handoverBusy}
                    onClick={() => void triggerImuHandover(diagTarget.imu, diagTarget.cid, "")}
                  >
                    ✂️ 断开户外连接并切回室内机
                  </Button>
                );
              }
              if (!isOutdoor && !isConnHere && otherConn) {
                return (
                  <Button
                    type="primary"
                    loading={handoverBusy}
                    onClick={() => void triggerImuHandover(diagTarget.imu, otherConn.collector_id, diagTarget.cid)}
                  >
                    ⚡ 断开「{collectorLabel(otherConn.collector_id)}」并切回本机
                  </Button>
                );
              }
              if (isConnHere && !isOutdoor) {
                return (
                  <Button
                    danger
                    loading={handoverBusy}
                    onClick={() => void triggerImuHandover(diagTarget.imu, diagTarget.cid, "bolangwang3")}
                  >
                    ✂️ 断开本机并切给户外机
                  </Button>
                );
              }
              return null;
            })()}
            {diagTarget && (
              <Button
                loading={diagLoading}
                onClick={() => void runImuDiagnose(diagTarget.cid, diagTarget.imu, diagTarget.dog)}
              >
                重新实扫检测
              </Button>
            )}
            <Button onClick={() => setDiagTarget(null)}>关闭</Button>
          </Space>
        }
      >
        {diagTarget && (() => {
          const hist = batHist[diagTarget.imu.toLowerCase()] || batHist[diagTarget.imu];
          const curCol = collectors.find((x) => x.collector_id === diagTarget.cid);
          const curRec = (curCol?.imus || []).find((x) => x.imu.toLowerCase() === diagTarget.imu.toLowerCase());
          const vNow = curRec?.battery_volts ?? hist?.last_v ?? null;
          return hist && hist.pts.length >= 2 ? (
            <div style={{ marginBottom: 12 }}>
              {renderBatteryChart(hist, vNow, { W: 600, H: 155, autoScale: batAutoScale, fullWidth: true, showToggle: true })}
            </div>
          ) : null;
        })()}
        {diagLoading ? (
          <div style={{ textAlign: "center", padding: "36px 0" }}>
            <Spin size="large" />
            <div style={{ marginTop: 14, color: "var(--sl-text2)", fontSize: 13 }}>
              正在远程对「{diagTarget ? collectorLabel(diagTarget.cid) : ""}」执行 5 秒实时蓝牙广播扫描 + 读取项圈重连日志...
            </div>
          </div>
        ) : diagRes ? (
          diagRes.ok ? (
            <Space direction="vertical" size={12} style={{ width: "100%" }}>
              <Alert
                type={diagRes.verdict_level || "info"}
                showIcon
                message={<b>{diagRes.verdict_title}</b>}
                description={diagRes.verdict_detail}
              />
              <Space wrap size={8}>
                <Tag color="geekblue">MAC：{diagRes.mac || "未知"}</Tag>
                <Tag color={diagRes.live_connected ? "green" : "default"}>
                  本机当前：{diagRes.live_connected ? `已连 ${diagRes.live_hz}Hz` : "未连接"}
                </Tag>
                <Tag color={diagRes.ble_found ? "green" : "red"}>
                  5秒实扫广播：{diagRes.ble_found ? `已扫到 (${diagRes.ble_rssi ?? "?"} dBm)` : "未扫到广播"}
                </Tag>
                {diagRes.other_pcs && diagRes.other_pcs.length > 0 && (
                  <Tag color="cyan">
                    其他电脑已连：{diagRes.other_pcs.map((x) => `${collectorLabel(x.collector_id)} ${x.hz}Hz`).join("、")}
                  </Tag>
                )}
              </Space>
              <div>
                <Text type="secondary" style={{ fontSize: 12 }}>最近 15 条该项圈日志（可确认是否触发自动重连 / 断联原因）：</Text>
                <pre
                  style={{
                    marginTop: 6,
                    padding: 10,
                    maxHeight: 240,
                    overflow: "auto",
                    background: "#0d0d0d",
                    border: "1px solid rgba(255,255,255,0.12)",
                    borderRadius: 6,
                    fontSize: 11,
                    lineHeight: 1.55,
                    color: "#d9d9d9",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                  }}
                >
                  {diagRes.log_lines && diagRes.log_lines.length > 0
                    ? diagRes.log_lines.join("\n")
                    : "今日日志中暂无该项圈的记录"}
                </pre>
              </div>
            </Space>
          ) : (
            <Alert type="error" showIcon message="诊断失败" description={diagRes.error || "未知错误"} />
          )
        ) : null}
      </Modal>
    </Space>
  );
}
