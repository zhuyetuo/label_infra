import { useEffect, useMemo, useRef, useState } from "react";

export interface BlindTimelineSeg {
  id: string;
  start_s: number;
  end_s: number;
}

const fmtSec = (s: number) => {
  const sec = Math.max(0, Math.floor(s));
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
};

/** 视频剪辑式交互 IMU 波形时间轴（纯物理振动能量，零 AI 预测） */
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
  onSelectSeg,
  onTrimSeg,
  onCommitTrim,
  label,
}: {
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
  onSelectSeg: (id: string) => void;
  onTrimSeg: (id: string, edge: "start" | "end", newT: number) => void;
  onCommitTrim: () => void;
  label: string;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<{ mode: "scrub" | "start" | "end"; segId?: string } | null>(null);
  const [width, setWidth] = useState(800);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const upd = () => setWidth(Math.max(200, el.clientWidth));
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

    ctx.fillStyle = "#14161c";
    ctx.fillRect(0, 0, width, height);

    const padBottom = 16;
    const plotH = height - padBottom;
    const xOf = (t: number) => ((t - winStart) / actualSpan) * width;

    const step = actualSpan <= 60 ? 5 : actualSpan <= 180 ? 15 : actualSpan <= 600 ? 60 : 300;
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.fillStyle = "rgba(255,255,255,0.45)";
    ctx.font = "10px monospace";
    const firstTick = Math.ceil(winStart / step) * step;
    for (let t = firstTick; t <= winEnd; t += step) {
      const x = xOf(t);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
      ctx.fillText(fmtSec(t), Math.min(width - 34, Math.max(2, x + 2)), height - 4);
    }

    if (energy.length > 0) {
      const barW = Math.max(1, width / actualSpan);
      const i0 = Math.max(0, Math.floor(winStart));
      const i1 = Math.min(energy.length - 1, Math.ceil(winEnd));
      for (let i = i0; i <= i1; i++) {
        const v = energy[i];
        if (v <= 0) continue;
        const norm = Math.min(1, v / scaleMax);
        const h = Math.max(1.5, norm * (plotH - 6));
        const x = xOf(i);
        if (norm >= 0.72) ctx.fillStyle = "rgba(255, 120, 117, 0.85)";
        else if (norm >= 0.42) ctx.fillStyle = "rgba(250, 173, 20, 0.72)";
        else ctx.fillStyle = "rgba(64, 169, 255, 0.48)";
        ctx.fillRect(x, plotH - h, barW >= 2 ? barW - 0.5 : Math.max(1, barW), h);
      }
    } else {
      ctx.fillStyle = "rgba(255,255,255,0.28)";
      ctx.font = "12px sans-serif";
      ctx.fillText("暂无该小时原始 IMU 波形（仍可点击/拖动进度条盲标）", 12, plotH / 2 + 4);
    }

    if (markStart != null && markStart >= winStart && markStart <= winEnd) {
      const mx = xOf(markStart);
      ctx.strokeStyle = "#ff4d4f";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(mx, 0);
      ctx.lineTo(mx, plotH);
      ctx.stroke();
      ctx.fillStyle = "#ff4d4f";
      ctx.fillRect(mx - 3, 0, 6, 8);
    }

    for (const seg of segments) {
      if (seg.end_s < winStart || seg.start_s > winEnd) continue;
      const sx = Math.max(0, xOf(seg.start_s));
      const ex = Math.min(width, xOf(seg.end_s));
      const sw = Math.max(3, ex - sx);
      const isAct = seg.id === activeSegId;
      ctx.fillStyle = isAct ? "rgba(82, 196, 26, 0.36)" : "rgba(82, 196, 26, 0.22)";
      ctx.fillRect(sx, 0, sw, plotH);
      ctx.strokeStyle = isAct ? "#73d13d" : "rgba(82,196,26,0.75)";
      ctx.lineWidth = isAct ? 2 : 1;
      ctx.strokeRect(sx, 0.5, sw, plotH - 1);
      if (isAct || actualSpan <= 180) {
        ctx.fillStyle = "#73d13d";
        ctx.fillRect(sx - 2, 0, 4, plotH);
        ctx.fillRect(ex - 2, 0, 4, plotH);
      }
    }

    const px = xOf(currentTime);
    if (px >= -2 && px <= width + 2) {
      ctx.strokeStyle = "#fadb14";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, plotH);
      ctx.stroke();
      ctx.fillStyle = "#fadb14";
      ctx.fillRect(px - 5, 0, 10, 7);
    }

    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(6, 5, Math.min(width - 12, label.length * 7.5 + 16), 16);
    ctx.fillStyle = "rgba(255,255,255,0.82)";
    ctx.font = "11px sans-serif";
    ctx.fillText(label, 12, 17);
  }, [width, height, energy, scaleMax, winStart, winEnd, actualSpan, currentTime, segments, activeSegId, markStart, label]);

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
      if (Math.abs(x - sx) <= 7) {
        dragRef.current = { mode: "start", segId: seg.id };
        onSelectSeg(seg.id);
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
      if (Math.abs(x - ex) <= 7) {
        dragRef.current = { mode: "end", segId: seg.id };
        onSelectSeg(seg.id);
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
      if (x > sx + 7 && x < ex - 7) {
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

  const onPointerUp = () => {
    const dr = dragRef.current;
    dragRef.current = null;
    if (dr && (dr.mode === "start" || dr.mode === "end")) {
      onCommitTrim();
    }
  };

  return (
    <div ref={wrapRef} style={{ width: "100%", borderRadius: 6, overflow: "hidden", border: "1px solid rgba(255,255,255,0.1)" }}>
      <canvas
        ref={canvasRef}
        style={{ display: "block", cursor: "crosshair", touchAction: "none" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      />
    </div>
  );
}
