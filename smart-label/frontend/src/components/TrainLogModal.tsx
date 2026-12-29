import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Checkbox, Modal, Space, Tag, Typography } from "antd";
import { trainLog, type TrainLog } from "@/api/training";

/**
 * 训练的实时日志。
 *
 * 训练动辄几十分钟，以前网页上只看得到「排队中 / 训练中」——出错了也得去算法机上
 * 翻文件。2026-09-23 第一次在网页上提交训练，步骤 0 就挂了，界面上还一直排着队。
 *
 * 做法：按偏移一段段接着要（每 2 秒），拿回来的直接追加。不每次拉全量——训练日志
 * 一跑就是几万行，每 2 秒全量拉一遍既慢又会让滚动条跳回顶上。
 */

const POLL_MS = 2000;
// 浏览器里最多留这么多字。几十分钟的训练能攒出几 MB 日志，全塞进一个 <pre>
// 页面会越来越卡；前面的截掉，要看全量去算法机上看文件
const MAX_CHARS = 400_000;

const STATUS: Record<TrainLog["status"], { color: string; label: string }> = {
  queued: { color: "default", label: "排队中" },
  running: { color: "processing", label: "训练中" },
  done: { color: "success", label: "完成" },
  failed: { color: "error", label: "失败" },
};

/**
 * 按终端的规矩渲染日志：`\r` 是"回到行首覆盖"，一行里只留最后一次写的内容。
 *
 * 进度条（tqdm 这类）就是靠 `\r` 把同一行反复刷新的——终端里看是一行在跳，
 * 原样写进文件就是几百个进度条首尾相连挤成一大坨（2026-09-23 第一次网页训练，
 * 「生成训练 CSV」那一步糊了半屏）。
 *
 * 还没换行的最后一行（进度条正在跑）也照这个处理，显示的就是最新进度。
 * 顺带去掉 ANSI 控制码：进度条会发 ESC[A 之类的"光标上移"，浏览器里只会显示成乱码。
 */
export function renderTerminal(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const noAnsi = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  return noAnsi
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      // 末尾正好是 \r 的话最后一段是空的——取最后一段有内容的
      const segs = line.split("\r");
      for (let i = segs.length - 1; i >= 0; i--) if (segs[i]) return segs[i];
      return "";
    })
    .join("\n");
}

function fmtDur(sec: number) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m ? `${m} 分 ${s} 秒` : `${s} 秒`;
}


interface LiveEp {
  ep: number;
  total: number;
  loss: number;
  acc: number;
  sec: number;
}
function parseLiveRuns(txt: string): LiveEp[][] {
  const re = /\[ep\s+(\d+)\/(\d+)\]\s+loss=([\d.]+)\s+train_acc=([\d.]+)(?:\s+\(([\d.]+)s\))?/g;
  const runs: LiveEp[][] = [];
  let cur: LiveEp[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(txt)) !== null) {
    const pt: LiveEp = {
      ep: Number(m[1]),
      total: Number(m[2]),
      loss: Number(m[3]),
      acc: Number(m[4]),
      sec: m[5] ? Number(m[5]) : 0,
    };
    if (cur.length > 0 && pt.ep <= cur[cur.length - 1].ep) {
      runs.push(cur);
      cur = [pt];
    } else {
      cur.push(pt);
    }
  }
  if (cur.length > 0) runs.push(cur);
  return runs;
}

function LiveMiniSvg({
  pts,
  field,
  color,
  title,
  fmt,
}: {
  pts: LiveEp[];
  field: "loss" | "acc";
  color: string;
  title: string;
  fmt: (v: number) => string;
}) {
  const W = 340;
  const H = 92;
  const padL = 38;
  const padR = 10;
  const padT = 10;
  const padB = 18;
  const vals = pts.map((p) => p[field]);
  const vMin = field === "acc" ? Math.max(0, Math.min(...vals) - 0.05) : Math.max(0, Math.min(...vals) * 0.9);
  const vMax = field === "acc" ? Math.min(1, Math.max(...vals) + 0.03) : Math.max(...vals) * 1.08 + 1e-4;
  const maxEp = Math.max(pts[0]?.total || 1, pts[pts.length - 1]?.ep || 1);
  const xOf = (ep: number) => padL + ((ep - 1) / Math.max(1, maxEp - 1)) * (W - padL - padR);
  const yOf = (v: number) => padT + (1 - (v - vMin) / Math.max(1e-6, vMax - vMin)) * (H - padT - padB);
  const d = pts.map((p, idx) => `${idx === 0 ? "M" : "L"}${xOf(p.ep).toFixed(1)},${yOf(p[field]).toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  return (
    <div style={{ flex: 1, minWidth: 260, background: "#111622", border: "1px solid #242c3d", borderRadius: 6, padding: "6px 10px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 2 }}>
        <span style={{ color: "#9aa5ba" }}>{title}</span>
        <b style={{ color }}>{fmt(last[field])}</b>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: 92, display: "block" }}>
        <line x1={padL} y1={padT} x2={W - padR} y2={padT} stroke="#232a3a" strokeDasharray="3 3" />
        <line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} stroke="#232a3a" />
        <text x={padL - 4} y={padT + 8} textAnchor="end" fontSize="9" fill="#6c778e">{fmt(vMax)}</text>
        <text x={padL - 4} y={H - padB} textAnchor="end" fontSize="9" fill="#6c778e">{fmt(vMin)}</text>
        <text x={padL} y={H - 4} fontSize="9" fill="#6c778e">E1</text>
        <text x={W - padR} y={H - 4} textAnchor="end" fontSize="9" fill="#6c778e">E{maxEp}</text>
        {pts.length >= 2 && <path d={d} fill="none" stroke={color} strokeWidth="2" />}
        <circle cx={xOf(last.ep)} cy={yOf(last[field])} r="3.2" fill={color} />
      </svg>
    </div>
  );
}

export default function TrainLogModal({
  versionId, onClose, onFinished,
}: {
  versionId: number | null;
  onClose: () => void;
  /** 训练结束（成功或失败）那一刻调一次，外面好刷新列表 */
  onFinished?: () => void;
}) {
  const [text, setText] = useState("");
  const [info, setInfo] = useState<TrainLog | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const offsetRef = useRef(0);
  const preRef = useRef<HTMLPreElement | null>(null);
  const finishedRef = useRef(false);
  const truncatedRef = useRef(false);

  // 换一版看：清空重来
  useEffect(() => {
    setText("");
    setInfo(null);
    setErr(null);
    offsetRef.current = 0;
    finishedRef.current = false;
    truncatedRef.current = false;
  }, [versionId]);

  useEffect(() => {
    if (versionId == null) return;
    let stop = false;
    let timer: number | null = null;

    const tick = async () => {
      // 本轮看到的状态和是否追到了末尾。**不能用组件 state 里的 info 判断**——
      // 这个函数是在 effect 里建的，闭包里的 info 永远是最初那个 null，
      // 拿它判断的话训练跑完了轮询也停不下来
      let lastStatus: TrainLog["status"] | null = null;
      let caughtUp = false;
      try {
        // 一次拿不完就接着拿，别等下一个 2 秒——刚打开一个跑完的任务时，
        // 一口气把已有的日志补齐
        for (let i = 0; i < 20 && !stop; i++) {
          const r = await trainLog(versionId, offsetRef.current);
          if (stop) return;
          setErr(null);
          setInfo(r);
          lastStatus = r.status;
          if (r.text) {
            setText((prev) => {
              const next = prev + r.text;
              if (next.length > MAX_CHARS) {
                truncatedRef.current = true;
                return next.slice(next.length - MAX_CHARS);
              }
              return next;
            });
          }
          const moved = r.offset !== offsetRef.current;
          offsetRef.current = r.offset;
          caughtUp = r.offset >= r.size;
          if (!moved || caughtUp) break;
        }
      } catch (e) {
        if (!stop) setErr(String((e as Error)?.message ?? e));
      }
      if (stop) return;
      // 结束了、而且日志已经追到末尾，就不再轮询
      if ((lastStatus === "done" || lastStatus === "failed") && caughtUp) return;
      timer = window.setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      stop = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [versionId]);

  // 训练结束那一刻通知外面一次（刷新列表）
  useEffect(() => {
    if (!info) return;
    if ((info.status === "done" || info.status === "failed") && !finishedRef.current) {
      finishedRef.current = true;
      onFinished?.();
    }
  }, [info, onFinished]);

  // 计时：跑着的时候每秒走一下
  useEffect(() => {
    if (info?.status !== "running") return;
    const t = window.setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => window.clearInterval(t);
  }, [info?.status]);

  // 跟随到底：新日志进来自动滚到最下面。人往上翻着看的时候把勾去掉就不跳
  useEffect(() => {
    if (follow && preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [text, follow]);

  // text 存原样（下一段接着追加时，一行可能正好切在进度条中间，得等拼齐了再处理），
  // 显示的时候再按终端规矩折叠
  const shown = useMemo(() => renderTerminal(text), [text]);
  const liveRuns = useMemo(() => parseLiveRuns(shown), [shown]);
  const curRun = liveRuns.length > 0 ? liveRuns[liveRuns.length - 1] : null;

  const st = info ? STATUS[info.status] : null;
  const elapsed =
    info?.started_at != null
      ? (info.finished_at ?? (info.status === "running" ? now : info.started_at)) - info.started_at
      : null;

  return (
    <Modal
      title={`训练日志 #${versionId ?? ""}`}
      open={versionId != null}
      onCancel={onClose}
      footer={null}
      width="80vw"
      destroyOnClose
    >
      <Space wrap style={{ marginBottom: 8 }}>
        {st && <Tag color={st.color}>{st.label}</Tag>}
        {info?.stage && (
          <Typography.Text>
            现在：<b>{info.stage}</b>
          </Typography.Text>
        )}
        {elapsed != null && elapsed > 0 && (
          <Typography.Text type="secondary">已用 {fmtDur(elapsed)}</Typography.Text>
        )}
        <Checkbox checked={follow} onChange={(e) => setFollow(e.target.checked)}>
          自动滚到最新
        </Checkbox>
      </Space>
      {err && <Alert type="warning" showIcon style={{ marginBottom: 8 }} message={`拿日志出错了（会接着重试）：${err}`} />}
      {info?.status === "failed" && info.error && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 8 }}
          message="训练失败"
          description={<pre style={{ whiteSpace: "pre-wrap", margin: 0, maxHeight: 160, overflow: "auto" }}>{info.error.slice(-1500)}</pre>}
        />
      )}
      {truncatedRef.current && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          日志太长，前面的已经截掉了，这里只留最近的一段。要看全量去算法机上看文件。
        </Typography.Text>
      )}
      {curRun && curRun.length > 0 && (() => {
        const last = curRun[curRun.length - 1];
        const pct = Math.min(100, Math.round((last.ep / Math.max(1, last.total)) * 100));
        const avgSec = curRun.reduce((a, b) => a + b.sec, 0) / curRun.length;
        const etaSec = avgSec > 0 ? Math.round((last.total - last.ep) * avgSec) : 0;
        const stageLbl = liveRuns.length <= 5 ? `第 ${liveRuns.length} 折` : "全量重训";
        return (
          <div style={{ marginBottom: 10, padding: "10px 12px", background: "#0f1420", border: "1px solid #242c3d", borderRadius: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8, fontSize: 12.5 }}>
              <span>
                <Tag color="cyan" style={{ marginRight: 6 }}>实时曲线 · {stageLbl}</Tag>
                <b>Epoch {last.ep}/{last.total}</b>（{pct}%）
                {avgSec > 0 && <span style={{ color: "#9aa5ba", marginLeft: 8 }}>单轮 {avgSec.toFixed(1)}s{etaSec > 0 ? ` · 本阶段预计剩余 ${fmtDur(etaSec)}` : ""}</span>}
              </span>
              <span style={{ color: "#9aa5ba" }}>共检测到 {liveRuns.length} 轮阶段</span>
            </div>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <LiveMiniSvg pts={curRun} field="loss" color="#fbbf24" title="实时 Loss（越低越好）" fmt={(v) => v.toFixed(3)} />
              <LiveMiniSvg pts={curRun} field="acc" color="#34d399" title="实时训练准确率" fmt={(v) => `${(v * 100).toFixed(1)}%`} />
            </div>
          </div>
        );
      })()}
      <pre
        ref={preRef}
        onScroll={(e) => {
          // 人往上翻就别再把他拽回底下；翻回到底再自动跟上
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          if (atBottom !== follow) setFollow(atBottom);
        }}
        style={{
          height: "60vh",
          overflow: "auto",
          margin: 0,
          padding: 12,
          background: "#0b0b0b",
          color: "#d6d6d6",
          fontSize: 12,
          lineHeight: 1.5,
          whiteSpace: "pre-wrap",
          wordBreak: "break-all",
          borderRadius: 6,
        }}
      >
        {shown || (info?.status === "queued" ? "排队中，还没开始跑…" : "等日志…")}
      </pre>
    </Modal>
  );
}
