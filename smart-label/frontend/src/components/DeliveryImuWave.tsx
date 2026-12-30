import { useEffect, useRef, useState } from "react";
import { Checkbox, Space, Spin, Typography } from "antd";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import request, { errMsg } from "@/utils/request";

/**
 * App 数据交付「看视频」弹窗里，画面下面那条 IMU 波形。
 *
 * 画面看不清时（狗背对镜头、栏杆挡着）靠波形判断：抓挠又快又密、静止几乎一条直线、
 * 没戴则连呼吸的小起伏都没有。横轴从事件起点算（0 = 事件开始），浅色底是事件本身，
 * 竖线是视频当前播到的位置。
 */

interface Series {
  t: number[];
  acc_x: number[];
  acc_y: number[];
  acc_z: number[];
  gyro_x: number[];
  gyro_y: number[];
  gyro_z: number[];
}

const ACC = [
  { key: "acc_x", label: "X", color: "#e74c3c" },
  { key: "acc_y", label: "Y", color: "#27ae60" },
  { key: "acc_z", label: "Z", color: "#3498db" },
] as const;
const GYRO = [
  { key: "gyro_x", label: "GX", color: "#e67e22" },
  { key: "gyro_y", label: "GY", color: "#1abc9c" },
  { key: "gyro_z", label: "GZ", color: "#9b59b6" },
] as const;

/** 每个项圈一个固定颜色（按编号取），表格「来源」和弹窗里一眼分出是哪个项圈 */
const IMU_PALETTE = ["#1677ff", "#fa8c16", "#52c41a", "#eb2f96", "#13c2c2", "#722ed1", "#fadb14", "#f5222d", "#2f54eb", "#a0d911"];
export function imuColor(imu: string): string {
  const n = parseInt((imu || "").replace(/\D/g, ""), 10);
  return Number.isFinite(n) ? IMU_PALETTE[n % IMU_PALETTE.length] : "#8c8c8c";
}
export function ImuTag({ imu, interactive }: { imu: string; interactive?: boolean }) {
  const c = imuColor(imu);
  return (
    <span
      style={{
        display: "inline-block", padding: "0 8px", marginRight: 6, lineHeight: "20px", fontSize: 12, fontWeight: 600,
        color: c, border: `1.5px solid ${c}`, background: c + "22", borderRadius: 4, whiteSpace: "nowrap",
        cursor: interactive ? "pointer" : undefined,
      }}
    >
      ● {imu || "?"}{interactive ? " ▾" : ""}
    </span>
  );
}

export interface DeliveryImuWaveProps {
  date: string;
  site: string;
  imu: string;
  imuNode?: React.ReactNode;
  /** 波形窗口（unix 秒） */
  winStartTs: number;
  winEndTs: number;
  /** 事件本身（unix 秒） */
  evStartTs: number;
  evDurS: number;
  /** 视频时间 -> unix 秒：unix = videoT + videoT0 */
  videoT0: number;
  videoRef: React.MutableRefObject<HTMLVideoElement | null>;
  color?: string;
  evSeq?: number;
  evLabel?: string;
  /** 非「仅本段」模式：按真实时间轴给波形分区着色，并醒目框出 [0, evDurS] 当前核对段 */
  zones?: Array<{ startTs: number; endTs: number; fill: string; border?: string; label?: string; textColor?: string; isCurrent?: boolean }>;
}

// 波形数据缓存：看视频时会预取下一条事件的波形，点过去就不用再等
const waveCache = new Map<string, Promise<Series>>();

export function loadImuWindow(q: { date: string; site: string; imu: string; start_ts: number; end_ts: number }): Promise<Series> {
  const key = `${q.date}|${q.site}|${q.imu}|${q.start_ts}|${q.end_ts}`;
  let pr = waveCache.get(key);
  if (!pr) {
    pr = request.get<never, Series>("/app-delivery/imu-window", { params: { ...q, max_points: 3000 }, silent: true } as never);
    pr.catch(() => waveCache.delete(key));
    waveCache.set(key, pr);
    while (waveCache.size > 40) waveCache.delete(waveCache.keys().next().value as string);
  }
  return pr;
}

export default function DeliveryImuWave(p: DeliveryImuWaveProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const [data, setData] = useState<Series | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [gyro, setGyro] = useState(false);

  useEffect(() => {
    let alive = true;
    setData(null);
    setErr(null);
    loadImuWindow({ date: p.date, site: p.site, imu: p.imu, start_ts: p.winStartTs, end_ts: p.winEndTs })
      .then((s) => alive && setData(s))
      .catch((e) => alive && setErr(errMsg(e)));
    return () => {
      alive = false;
    };
  }, [p.date, p.site, p.imu, p.winStartTs, p.winEndTs]);

  // 画图：横轴 = 相对事件起点的秒
  useEffect(() => {
    const el = boxRef.current;
    if (!el || !data || !data.t.length) return;
    const off = p.winStartTs - p.evStartTs;
    const chans = gyro ? GYRO : ACC;
    // 检测蓝牙断包空洞（相邻样本间隔 > 5s）：插入 null 断开折线并标记阴影带，避免把长达几分钟的蓝牙丢包画成假斜直线
    const xs: number[] = [];
    const chanData: Array<Array<number | null>> = chans.map(() => []);
    const bleGaps: Array<[number, number]> = [];
    for (let i = 0; i < data.t.length; i++) {
      const curS = data.t[i] / 1000 + off;
      if (i > 0 && data.t[i] - data.t[i - 1] > 5000) {
        const prevS = data.t[i - 1] / 1000 + off;
        bleGaps.push([prevS, curS]);
        xs.push((prevS + curS) / 2);
        for (let c = 0; c < chans.length; c++) chanData[c].push(null);
      }
      xs.push(curS);
      for (let c = 0; c < chans.length; c++) {
        chanData[c].push(data[chans[c].key][i]);
      }
    }
    const evS = 0;
    const evE = p.evDurS;
    const shade = p.color ?? "#1677ff";
    const hasZones = !!(p.zones && p.zones.length > 0);
    const plotH = hasZones ? 148 : 134;
    const opts: uPlot.Options = {
      width: el.clientWidth || 760,
      height: plotH,
      padding: hasZones ? [24, 8, 0, 0] : [8, 8, 0, 0],
      legend: { show: false },
      cursor: { drag: { x: false, y: false } },
      scales: { x: { time: false } },
      axes: [
        { stroke: "#999", grid: { stroke: "rgba(255,255,255,0.06)" }, values: (_u, v) => v.map((x) => `${x}s`) },
        { stroke: "#999", grid: { stroke: "rgba(255,255,255,0.06)" }, size: 44 },
      ],
      series: [{}, ...chans.map((c) => ({ label: c.label, stroke: c.color, width: 1, spanGaps: false }))],
      hooks: {
        drawClear: [
          (u) => {
            const ctx = u.ctx;
            ctx.save();
            const bLeft = u.bbox.left;
            const bRight = u.bbox.left + u.bbox.width;
            if (p.zones && p.zones.length > 0) {
              const curX0 = Math.max(bLeft, Math.min(bRight, u.valToPos(evS, "x", true)));
              const curX1 = Math.max(bLeft, Math.min(bRight, u.valToPos(evE, "x", true)));
              const curMid = (curX0 + curX1) / 2;
              const durTxt = Number.isInteger(p.evDurS) ? `${p.evDurS}s` : `${p.evDurS.toFixed(1)}s`;
              const badgeText = `★ 当前段${p.evSeq != null ? ` #${p.evSeq}` : ""}${p.evLabel ? ` · ${p.evLabel}` : ""} (0~${durTxt})`;
              ctx.font = "bold 11px system-ui, -apple-system, sans-serif";
              const badgeW = Math.ceil(ctx.measureText(badgeText).width) + 14;
              const badgeLeft = Math.max(bLeft + 2, Math.min(bRight - badgeW - 2, curMid - badgeW / 2));
              const badgeRight = badgeLeft + badgeW;

              for (const z of p.zones) {
                const rawX0 = u.valToPos(z.startTs - p.evStartTs, "x", true);
                const rawX1 = u.valToPos(z.endTs - p.evStartTs, "x", true);
                const x0 = Math.max(bLeft, Math.min(bRight, rawX0));
                const x1 = Math.max(bLeft, Math.min(bRight, rawX1));
                const w = x1 - x0;
                if (w <= 0.5) continue;
                ctx.fillStyle = z.fill;
                ctx.fillRect(x0, u.bbox.top, w, u.bbox.height);
                if (z.border && !z.isCurrent) {
                  ctx.strokeStyle = z.border;
                  ctx.lineWidth = 1.2;
                  ctx.setLineDash([4, 3]);
                  ctx.beginPath();
                  ctx.moveTo(x0, u.bbox.top);
                  ctx.lineTo(x0, u.bbox.top + u.bbox.height);
                  ctx.moveTo(x1, u.bbox.top);
                  ctx.lineTo(x1, u.bbox.top + u.bbox.height);
                  ctx.stroke();
                  ctx.setLineDash([]);
                }
                if (z.label && !z.isCurrent && w >= 42) {
                  const cx = (x0 + x1) / 2;
                  const lblHalf = ctx.measureText(z.label).width / 2 + 4;
                  const collidesBadge = (cx + lblHalf) > badgeLeft && (cx - lblHalf) < badgeRight;
                  if (!collidesBadge) {
                    ctx.font = "bold 11px system-ui, -apple-system, sans-serif";
                    ctx.fillStyle = z.textColor || "rgba(255,255,255,0.82)";
                    ctx.textAlign = "center";
                    ctx.fillText(z.label, cx, Math.max(12, u.bbox.top - 7));
                  }
                }
              }

              // 前后背景段轻微压暗，让中间 [0, evDurS] 当前核对段一眼聚焦
              ctx.fillStyle = "rgba(0, 0, 0, 0.24)";
              if (curX0 > bLeft + 1) {
                ctx.fillRect(bLeft, u.bbox.top, curX0 - bLeft, u.bbox.height);
              }
              if (curX1 < bRight - 1) {
                ctx.fillRect(curX1, u.bbox.top, bRight - curX1, u.bbox.height);
              }

              // 当前段 [0, evDurS]：浅色底 + 淡虚线左右边界（不遮挡起止波形细节）+ 细上下边线
              const curW = Math.max(3, curX1 - curX0);
              ctx.fillStyle = "rgba(250, 219, 20, 0.08)";
              ctx.fillRect(curX0, u.bbox.top, curW, u.bbox.height);

              ctx.fillStyle = "rgba(250, 219, 20, 0.45)";
              ctx.fillRect(curX0, u.bbox.top, curW, 1.5);
              ctx.fillRect(curX0, u.bbox.top + u.bbox.height - 1.5, curW, 1.5);

              ctx.strokeStyle = "rgba(250, 219, 20, 0.52)";
              ctx.lineWidth = 1;
              ctx.setLineDash([4, 3]);
              ctx.beginPath();
              ctx.moveTo(curX0 + 0.5, u.bbox.top);
              ctx.lineTo(curX0 + 0.5, u.bbox.top + u.bbox.height);
              ctx.moveTo(Math.max(curX0 + 2, curX1 - 0.5), u.bbox.top);
              ctx.lineTo(Math.max(curX0 + 2, curX1 - 0.5), u.bbox.top + u.bbox.height);
              ctx.stroke();
              ctx.setLineDash([]);

              // 顶部实心胶囊标签放在波形区上方专属留白带（完全不与红/绿/蓝波形线条重叠！）
              const badgeH = 17;
              const badgeY = Math.max(1, u.bbox.top - badgeH - 5);
              ctx.fillStyle = "#fadb14";
              ctx.beginPath();
              ctx.roundRect(badgeLeft, badgeY, badgeW, badgeH, 4);
              ctx.fill();
              const arrowX = Math.max(badgeLeft + 8, Math.min(badgeRight - 8, curMid));
              ctx.beginPath();
              ctx.moveTo(arrowX - 4, badgeY + badgeH);
              ctx.lineTo(arrowX + 4, badgeY + badgeH);
              ctx.lineTo(arrowX, u.bbox.top);
              ctx.closePath();
              ctx.fill();

              ctx.font = "bold 11px system-ui, -apple-system, sans-serif";
              ctx.fillStyle = "#141414";
              ctx.textAlign = "center";
              ctx.fillText(badgeText, badgeLeft + badgeW / 2, badgeY + 12.5);
            } else {
              const x0 = Math.max(bLeft, Math.min(bRight, u.valToPos(evS, "x", true)));
              const x1 = Math.max(bLeft, Math.min(bRight, u.valToPos(evE, "x", true)));
              ctx.fillStyle = shade + "22";
              ctx.fillRect(x0, u.bbox.top, Math.max(1, x1 - x0), u.bbox.height);
            }
            // 绘制蓝牙断连无包区间提示（仍支持点击跳转看对应时刻视频）
            for (const [gs, ge] of bleGaps) {
              const gx0 = Math.max(bLeft, Math.min(bRight, u.valToPos(gs, "x", true)));
              const gx1 = Math.max(bLeft, Math.min(bRight, u.valToPos(ge, "x", true)));
              const gw = gx1 - gx0;
              if (gw > 2) {
                ctx.fillStyle = "rgba(140, 140, 140, 0.14)";
                ctx.fillRect(gx0, u.bbox.top, gw, u.bbox.height);
                if (gw >= 88) {
                  ctx.font = "11px system-ui, -apple-system, sans-serif";
                  ctx.fillStyle = "rgba(255, 255, 255, 0.58)";
                  ctx.textAlign = "center";
                  ctx.fillText(`⚠ 此段项圈蓝牙无包 (${Math.round(ge - gs)}s)`, (gx0 + gx1) / 2, u.bbox.top + u.bbox.height / 2 + 4);
                }
              }
            }
            ctx.restore();
          },
        ],
      },
    };
    const plot = new uPlot(opts, [xs, ...chanData] as uPlot.AlignedData, el);
    plotRef.current = plot;
    const ro = new ResizeObserver(() => plot.setSize({ width: el.clientWidth, height: plotH }));
    ro.observe(el);
    return () => {
      ro.disconnect();
      plot.destroy();
      plotRef.current = null;
    };
  }, [data, gyro, p.winStartTs, p.evStartTs, p.evDurS, p.evSeq, p.evLabel, p.color, p.zones]);

  // 播放头跟着视频走
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const u = plotRef.current;
      const v = p.videoRef.current;
      const h = headRef.current;
      if (u && v && h) {
        const rel = v.currentTime + p.videoT0 - p.evStartTs;
        const [mn, mx] = [u.scales.x.min ?? 0, u.scales.x.max ?? 0];
        if (rel >= mn && rel <= mx) {
          h.style.display = "block";
          h.style.left = `${u.over.offsetLeft + u.valToPos(rel, "x")}px`;
          h.style.top = `${u.over.offsetTop}px`;
          h.style.height = `${u.over.clientHeight}px`;
        } else {
          h.style.display = "none";
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [p.videoRef, p.videoT0, p.evStartTs]);

  // 点波形跳到那一刻；按住拖动 = 拖播放头（视频跟着走）
  const dragRef = useRef(false);
  const seekTo = (clientX: number) => {
    const u = plotRef.current;
    const v = p.videoRef.current;
    if (!u || !v) return;
    const rect = u.over.getBoundingClientRect();
    const x = Math.min(rect.width, Math.max(0, clientX - rect.left));
    const rel = u.posToVal(x, "x");
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity;
    v.currentTime = Math.max(0, Math.min(Math.max(0, dur - 0.15), rel + p.evStartTs - p.videoT0));
  };
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    seekTo(e.clientX);
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) seekTo(e.clientX);
  };
  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
  };

  return (
    <div style={{ marginTop: 5 }}>
      <Space size={12} style={{ marginBottom: 2 }}>
        <span style={{ fontSize: 12 }}>
          {p.imuNode ?? <ImuTag imu={p.imu} />}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            波形（0s = 事件开始，按住拖动黄色播放头可跳转）
          </Typography.Text>
        </span>
        <Checkbox checked={gyro} onChange={(e) => setGyro(e.target.checked)} style={{ fontSize: 12 }}>
          看角速度
        </Checkbox>
        <Space size={8} style={{ fontSize: 12 }}>
          {(gyro ? GYRO : ACC).map((c) => (
            <span key={c.key} style={{ color: c.color }}>■ {c.label}</span>
          ))}
        </Space>
      </Space>
      {err ? (
        <Typography.Text type="warning" style={{ fontSize: 12 }}>波形加载失败：{err}</Typography.Text>
      ) : !data ? (
        <div style={{ height: 134, display: "flex", alignItems: "center", justifyContent: "center" }}><Spin size="small" /></div>
      ) : !data.t.length ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>这段时间这只项圈没有 IMU 数据（可能断连）</Typography.Text>
      ) : (
        <div
          style={{ position: "relative", cursor: "ew-resize", touchAction: "none", userSelect: "none" }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        >
          <div ref={boxRef} style={{ width: "100%" }} />
          {/* 播放头：竖线 + 顶上一个把手，按住波形任意位置左右拖 */}
          <div ref={headRef} style={{ position: "absolute", width: 2, marginLeft: -1, background: "#fadb14", pointerEvents: "none", display: "none" }}>
            <div style={{ position: "absolute", top: -6, left: -5, width: 12, height: 10, background: "#fadb14", borderRadius: 2 }} />
          </div>
        </div>
      )}
    </div>
  );
}
