import { useEffect, useMemo, useRef, useState } from "react";

export interface BlindTimelineSeg {
  id: string;
  start_s: number;
  end_s: number;
}

export interface BlindAiHint {
  start_s: number;
  end_s: number;
  models: string[];
}

export interface BlindRawWave {
  t: number[];
  ax: number[];
  ay: number[];
  az: number[];
  gx?: number[];
  gy?: number[];
  gz?: number[];
  has_gyro?: boolean;
}

const fmtSec = (s: number) => {
  const sec = Math.max(0, Math.floor(s));
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
};

/** 视频剪辑式交互 IMU 波形时间轴（支持滚轮缩放、拖拽起止、纯物理振动能量） */
export default function BlindImuTimeline({
  energy,
  duration,
  currentTime,
  segments,
  activeSegId,
  markStart,
  winStart,
  winSpan,
  height,
  onSeek,
  onSeekEnd,
  onSelectSeg,
  onTrimSeg,
  onCommitTrim,
  onWheelZoom,
  activeRanges,
  aiHints,
  rawWave,
  rawMode,
  label,
}: {
  activeRanges?: [number, number][];
  aiHints?: BlindAiHint[];
  rawWave?: BlindRawWave | null;
  rawMode?: "3ax" | "6ax" | "energy";
  energy: number[];
  duration: number;
  currentTime: number;
  segments: BlindTimelineSeg[];
  activeSegId: string | null;
  markStart: number | null;
  winStart: number;
  winSpan: number;
  height: number;
  onSeek: (t: number) => void;
  onSeekEnd?: (t: number) => void;
  onSelectSeg: (id: string) => void;
  onTrimSeg: (id: string, edge: "start" | "end", newT: number) => void;
  onCommitTrim: () => void;
  onWheelZoom?: (deltaY: number, deltaX: number, ctrlKey: boolean) => void;
  label: string;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<{ mode: "scrub" | "start" | "end"; segId?: string } | null>(null);
  const [width, setWidth] = useState(1200);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const upd = () => setWidth(Math.max(240, el.clientWidth));
    upd();
    const ro = new ResizeObserver(upd);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const winEnd = Math.min(Math.max(duration, winSpan), winStart + winSpan);
  const actualSpan = Math.max(1, winEnd - winStart);

  const scaleMax = useMemo(() => {
    if (!energy.length) return 1;
    const s = Math.max(0, Math.floor(winStart));
    const e = Math.min(energy.length, Math.ceil(winEnd));
    const vals = energy.slice(s, e).filter((v) => v > 0).sort((a, b) => a - b);
    if (!vals.length) return 1;
    return Math.max(0.5, vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.992))] * 1.15);
  }, [energy, winStart, winEnd]);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.floor(width * dpr);
    cv.height = Math.floor(height * dpr);
    cv.style.width = `${width}px`;
    cv.style.height = `${height}px`;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    ctx.fillStyle = "#12141a";
    ctx.fillRect(0, 0, width, height);

    const padBottom = 18;
    const plotH = height - padBottom;
    const xOf = (t: number) => ((t - winStart) / actualSpan) * width;

    // Grid & time ruler
    const step =
      actualSpan <= 20 ? 2 :
      actualSpan <= 60 ? 5 :
      actualSpan <= 180 ? 15 :
      actualSpan <= 360 ? 30 :
      actualSpan <= 600 ? 60 : 300;
    ctx.strokeStyle = "rgba(255,255,255,0.07)";
    ctx.fillStyle = "rgba(255,255,255,0.5)";
    ctx.font = "11px monospace";
    const firstTick = Math.ceil(winStart / step) * step;
    for (let t = firstTick; t <= winEnd; t += step) {
      const x = xOf(t);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
      ctx.fillText(fmtSec(t), Math.min(width - 38, Math.max(2, x + 3)), height - 4);
    }

    // 1) Pure physical active-region shading (skip dead-still sleep, zero AI bias)
    if (activeRanges && activeRanges.length > 0) {
      ctx.fillStyle = "rgba(64, 169, 255, 0.085)";
      for (const [rs, re] of activeRanges) {
        if (re < winStart || rs > winEnd) continue;
        const sx = Math.max(0, xOf(rs));
        const ex = Math.min(width, xOf(re));
        ctx.fillRect(sx, 0, Math.max(1, ex - sx), plotH);
      }
    }

    // 2) Optional AI scratch hints overlay (purple translucent bands, ONLY when toggled ON)
    if (aiHints && aiHints.length > 0) {
      for (const h of aiHints) {
        if (h.end_s < winStart || h.start_s > winEnd) continue;
        const rawSx = xOf(h.start_s);
        const rawEx = xOf(h.end_s);
        const rawW = rawEx - rawSx;
        const minW = actualSpan > 600 ? 6 : 4;
        const cx = (rawSx + rawEx) / 2;
        const sw = Math.max(minW, rawW);
        const sx = Math.max(0, Math.min(width - sw, rawW < minW ? cx - sw / 2 : rawSx));
        // Vivid magenta/purple band + bright top/bottom caps + crisp side border so thin hints never get missed
        ctx.fillStyle = "rgba(217, 70, 239, 0.34)";
        ctx.fillRect(sx, 0, sw, plotH);
        ctx.strokeStyle = "rgba(232, 121, 249, 0.85)";
        ctx.lineWidth = 1;
        ctx.strokeRect(sx + 0.5, 0.5, Math.max(1, sw - 1), plotH - 1);
        ctx.fillStyle = "#f0abfc";
        ctx.fillRect(sx, 0, sw, actualSpan > 600 ? 6 : 5);
        ctx.fillStyle = "#d946ef";
        ctx.fillRect(sx, plotH - 3, sw, 3);
      }
    }

    // 3) Signed raw 3-axis / 6-axis waveform (positive & negative around 0)
    const useRaw = rawMode !== "energy" && rawWave && rawWave.t.length > 1;
    if (useRaw && rawWave) {
      const ts = rawWave.t;
      const n = ts.length;
      const lowerBound = (target: number) => {
        let lo = 0, hi = n;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (ts[mid] < target) lo = mid + 1; else hi = mid; }
        return lo;
      };
      const i0 = Math.max(0, lowerBound(winStart - 0.5) - 1);
      const i1 = Math.min(n - 1, lowerBound(winEnd + 0.5));
      const stride = Math.max(1, Math.floor((i1 - i0 + 1) / Math.max(600, width * 2)));

      let maxAbs = 1.2;
      for (let i = i0; i <= i1; i += stride) {
        const a = Math.max(Math.abs(rawWave.ax[i]), Math.abs(rawWave.ay[i]), Math.abs(rawWave.az[i]));
        if (a > maxAbs) maxAbs = a;
      }
      maxAbs = Math.min(16, Math.max(1.2, maxAbs * 1.12));
      const yAcc = (v: number) => plotH / 2 - (v / maxAbs) * (plotH * 0.44);

      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, plotH / 2);
      ctx.lineTo(width, plotH / 2);
      ctx.stroke();

      ctx.fillStyle = "rgba(255,255,255,0.45)";
      ctx.font = "10px monospace";
      ctx.fillText(`+${maxAbs.toFixed(1)}g`, 4, 11);
      if (plotH >= 60) ctx.fillText("0", 4, plotH / 2 - 3);
      ctx.fillText(`-${maxAbs.toFixed(1)}g`, 4, plotH - 4);

      const drawLine = (vals: number[], color: string, lw: number, yFn: (v: number) => number, dash?: number[]) => {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        if (dash) ctx.setLineDash(dash);
        ctx.beginPath();
        let started = false;
        for (let i = i0; i <= i1; i += stride) {
          const x = xOf(ts[i]);
          const y = yFn(vals[i]);
          if (!started) { ctx.moveTo(x, y); started = true; }
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      };

      drawLine(rawWave.ax, "#ff7875", 1.35, yAcc);
      drawLine(rawWave.ay, "#95de64", 1.35, yAcc);
      drawLine(rawWave.az, "#69b1ff", 1.35, yAcc);

      if (rawMode === "6ax" && rawWave.has_gyro && rawWave.gx && rawWave.gy && rawWave.gz) {
        let gAbs = 120;
        for (let i = i0; i <= i1; i += stride) {
          const gm = Math.max(Math.abs(rawWave.gx[i]), Math.abs(rawWave.gy[i]), Math.abs(rawWave.gz[i]));
          if (gm > gAbs) gAbs = gm;
        }
        gAbs = Math.min(2000, gAbs * 1.12);
        const yGyr = (v: number) => plotH / 2 - (v / gAbs) * (plotH * 0.42);
        drawLine(rawWave.gx, "rgba(255,169,64,0.85)", 1.0, yGyr, [4, 3]);
        drawLine(rawWave.gy, "rgba(179,127,235,0.85)", 1.0, yGyr, [4, 3]);
        drawLine(rawWave.gz, "rgba(54,207,201,0.85)", 1.0, yGyr, [4, 3]);
        ctx.fillStyle = "rgba(255,169,64,0.75)";
        ctx.fillText(`±${Math.round(gAbs)}°/s`, width - 58, 11);
      }
    } else if (energy.length > 0) {
      const i0 = Math.max(0, Math.floor(winStart));
      const i1 = Math.min(energy.length - 1, Math.ceil(winEnd));
      if (actualSpan <= 300) {
        // Horizontal guide lines
        ctx.strokeStyle = "rgba(255,255,255,0.04)";
        for (const frac of [0.25, 0.5, 0.75]) {
          const gy = plotH * (1 - frac);
          ctx.beginPath();
          ctx.moveTo(0, gy);
          ctx.lineTo(width, gy);
          ctx.stroke();
        }
        // Smooth filled waveform envelope
        const grad = ctx.createLinearGradient(0, 0, 0, plotH);
        grad.addColorStop(0, "rgba(255, 120, 117, 0.75)");
        grad.addColorStop(0.45, "rgba(250, 173, 20, 0.55)");
        grad.addColorStop(1, "rgba(64, 169, 255, 0.16)");

        ctx.beginPath();
        ctx.moveTo(xOf(i0 + 0.5), plotH);
        for (let i = i0; i <= i1; i++) {
          const norm = Math.min(1, energy[i] / scaleMax);
          ctx.lineTo(xOf(i + 0.5), plotH - norm * (plotH - 8));
        }
        ctx.lineTo(xOf(i1 + 0.5), plotH);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        // Crisp top line
        ctx.beginPath();
        for (let i = i0; i <= i1; i++) {
          const norm = Math.min(1, energy[i] / scaleMax);
          const x = xOf(i + 0.5);
          const y = plotH - norm * (plotH - 8);
          if (i === i0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = "rgba(255, 214, 102, 0.92)";
        ctx.lineWidth = 1.6;
        ctx.stroke();

        // Subtle second dots when deeply zoomed (<=60s)
        if (actualSpan <= 60) {
          for (let i = i0; i <= i1; i++) {
            const norm = Math.min(1, energy[i] / scaleMax);
            if (norm < 0.05) continue;
            const x = xOf(i + 0.5);
            const y = plotH - norm * (plotH - 8);
            ctx.fillStyle = norm >= 0.72 ? "#ff7875" : norm >= 0.42 ? "#ffc53d" : "#69b1ff";
            ctx.beginPath();
            ctx.arc(x, y, 2.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else {
        const barW = Math.max(1, width / actualSpan);
        for (let i = i0; i <= i1; i++) {
          const v = energy[i];
          if (v <= 0) continue;
          const norm = Math.min(1, v / scaleMax);
          const h = Math.max(1.5, norm * (plotH - 6));
          const x = xOf(i);
          if (norm >= 0.72) ctx.fillStyle = "rgba(255, 120, 117, 0.88)";
          else if (norm >= 0.42) ctx.fillStyle = "rgba(250, 173, 20, 0.76)";
          else ctx.fillStyle = "rgba(64, 169, 255, 0.48)";
          ctx.fillRect(x, plotH - h, barW >= 2 ? barW - 0.5 : Math.max(1, barW), h);
        }
      }
    } else {
      ctx.fillStyle = "rgba(255,255,255,0.28)";
      ctx.font = "12px sans-serif";
      ctx.fillText("暂无该小时原始 IMU 波形（仍可点击/拖动进度条盲标）", 12, plotH / 2 + 4);
    }

    // Pending markStart
    if (markStart != null && markStart >= winStart && markStart <= winEnd) {
      const mx = xOf(markStart);
      ctx.strokeStyle = "#ff4d4f";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(mx, 0);
      ctx.lineTo(mx, plotH);
      ctx.stroke();
      ctx.fillStyle = "#ff4d4f";
      ctx.fillRect(mx - 4, 0, 8, 8);
    }

    // Marked segments with trim handles
    for (const seg of segments) {
      if (seg.end_s < winStart || seg.start_s > winEnd) continue;
      const sx = Math.max(0, xOf(seg.start_s));
      const ex = Math.min(width, xOf(seg.end_s));
      const sw = Math.max(4, ex - sx);
      const isAct = seg.id === activeSegId;
      ctx.fillStyle = isAct ? "rgba(82, 196, 26, 0.34)" : "rgba(82, 196, 26, 0.2)";
      ctx.fillRect(sx, 0, sw, plotH);
      ctx.strokeStyle = isAct ? "#73d13d" : "rgba(82,196,26,0.75)";
      ctx.lineWidth = isAct ? 2 : 1;
      ctx.strokeRect(sx, 0.5, sw, plotH - 1);
      if (isAct || actualSpan <= 300) {
        ctx.fillStyle = "#73d13d";
        ctx.fillRect(sx - 2, 0, 5, plotH);
        ctx.fillRect(ex - 3, 0, 5, plotH);
      }
    }

    // Yellow playhead
    const px = xOf(currentTime);
    if (px >= -2 && px <= width + 2) {
      ctx.strokeStyle = "#fadb14";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, plotH);
      ctx.stroke();
      ctx.fillStyle = "#fadb14";
      ctx.fillRect(px - 6, 0, 12, 8);
    }


  }, [width, height, energy, scaleMax, winStart, winEnd, actualSpan, currentTime, segments, activeSegId, markStart, activeRanges, aiHints, rawWave, rawMode, label]);

  const timeFromClientX = (clientX: number) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return winStart + ratio * actualSpan;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const t = timeFromClientX(e.clientX);
    for (const seg of segments) {
      if (seg.end_s < winStart || seg.start_s > winEnd) continue;
      const sx = ((seg.start_s - winStart) / actualSpan) * rect.width;
      const ex = ((seg.end_s - winStart) / actualSpan) * rect.width;
      if (Math.abs(x - sx) <= 8) {
        dragRef.current = { mode: "start", segId: seg.id };
        onSelectSeg(seg.id);
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
      if (Math.abs(x - ex) <= 8) {
        dragRef.current = { mode: "end", segId: seg.id };
        onSelectSeg(seg.id);
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
      if (x > sx + 8 && x < ex - 8) {
        onSelectSeg(seg.id);
      }
    }
    dragRef.current = { mode: "scrub" };
    onSeek(t);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const dr = dragRef.current;
    if (!dr) return;
    const t = Math.min(duration, Math.max(0, timeFromClientX(e.clientX)));
    if (dr.mode === "scrub") {
      onSeek(t);
    } else if (dr.segId) {
      onTrimSeg(dr.segId, dr.mode, t);
      onSeek(t);
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const dr = dragRef.current;
    dragRef.current = null;
    if (dr) {
      const t = Math.min(duration, Math.max(0, timeFromClientX(e.clientX)));
      if (dr.mode === "scrub" && onSeekEnd) onSeekEnd(t);
      if (dr.mode === "start" || dr.mode === "end") onCommitTrim();
    }
  };

  return (
    <div
      ref={wrapRef}
      style={{ width: "100%", borderRadius: 6, overflow: "hidden", border: "1px solid rgba(255,255,255,0.12)" }}
      onWheel={(e) => {
        if (!onWheelZoom) return;
        e.preventDefault();
        onWheelZoom(e.deltaY, e.deltaX, e.ctrlKey || e.metaKey);
      }}
    >
      {label && (
        <div style={{ fontSize: 11, color: "rgba(255,255,255,0.62)", padding: "2px 8px", background: "rgba(255,255,255,0.03)", borderBottom: "1px solid rgba(255,255,255,0.06)", lineHeight: "16px" }}>
          {label}
        </div>
      )}
      <canvas
        ref={canvasRef}
        style={{ display: "block", cursor: "crosshair", touchAction: "none" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onLostPointerCapture={onPointerUp}
      />
    </div>
  );
}
