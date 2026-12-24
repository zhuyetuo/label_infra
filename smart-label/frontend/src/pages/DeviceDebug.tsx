import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert, Button, Card, Checkbox, Col, InputNumber, Popover, Row, Segmented, Space, Statistic, Switch, Table, Tag, Tooltip, Typography, message, theme,
} from "antd";
import uPlot from "uplot";
import { QuestionCircleOutlined } from "@ant-design/icons";
import DeviceServerCompare, { type BoardEvent } from "@/components/DeviceServerCompare";
import DeviceClockCompare from "@/components/DeviceClockCompare";
import DeviceSelfTest from "@/components/DeviceSelfTest";
import "uplot/dist/uPlot.min.css";
import {
  BEHAV_NAMES, CMD, DP, PC, PC5515, WIT, WitStream, type WitBatteryInfo, assessRate, buildAckFrame, buildTimeFrame, parse5515Frame, parseDps, parseFrame, parseSegments,
  type Pc5515Info, type Pc5515Result, type PcSegment, type RateAssess,
} from "@/utils/imuProtocols";

/**
 * 设备调试：用打开网页这台电脑的蓝牙直接连 IMU（Web Bluetooth，Chrome / Edge），
 * 实时看波形、采样率是不是期望值、每帧间隔稳不稳；自制项圈还能校时、看当前行为 / 行为片段。
 * 不经过服务器，数据只在这个页面里；要留就「录制」下载 CSV。
 *
 * 浏览器只在 https 或 localhost 上开放蓝牙。平台是 http + 局域网 IP 时，要在调试的那台电脑上
 * 把这个地址加进 Chrome 的「当作安全来源」白名单（页面上有步骤）。
 */
type Kind = "pc" | "pc5515" | "pc5515_srv" | "wit" | "wit_srv";
interface Sample { host: number; dev: number | null; ax: number; ay: number; az: number; gx?: number; gy?: number; gz?: number }

const KEEP_S = 600;         // 保留最近这么多秒（服务端预测要拿最近几分钟的原始采样去跑）
const PLOT_S = 10;

// Web Bluetooth 的类型 TS 自带的 lib 里没有，这里只声明用到的那几样
type BtChar = { startNotifications(): Promise<BtChar>; addEventListener(t: string, f: (e: Event) => void): void; writeValueWithoutResponse?(v: BufferSource): Promise<void>; writeValueWithResponse?(v: BufferSource): Promise<void>; writeValue(v: BufferSource): Promise<void>; value?: DataView; properties: { notify: boolean } };
type BtService = { getCharacteristic(u: string): Promise<BtChar>; getCharacteristics(): Promise<BtChar[]> };
type BtServer = { connected: boolean; getPrimaryService(u: string): Promise<BtService>; disconnect(): void };
type BtDevice = {
  name?: string; id: string; gatt?: { connect(): Promise<BtServer>; connected?: boolean };
  addEventListener(t: string, f: () => void): void; removeEventListener?(t: string, f: () => void): void;
  // 设备不在旁边时直接 connect 会失败：先等它的广播，收到再连
  watchAdvertisements?(): Promise<void>;
};
// getDevices：拿到之前授权过的设备，不用再弹选择框（Chrome 要开 #enable-web-bluetooth-new-permissions-backend）
const bt = () => (navigator as unknown as { bluetooth?: { requestDevice(o: unknown): Promise<BtDevice>; getDevices?(): Promise<BtDevice[]> } }).bluetooth;
const LAST_KEY = "smart-label:ble-last";

export default function DeviceDebug() {
  const { token } = theme.useToken();
  const [kind, setKindState] = useState<Kind>(() => {
    try {
      const v = localStorage.getItem("smart-label:device-debug-kind");
      return v === "pc" || v === "pc5515" || v === "pc5515_srv" || v === "wit" ? v : "pc";
    } catch { return "pc"; }
  });
  const setKind = (v: Kind) => {
    setKindState(v);
    try { localStorage.setItem("smart-label:device-debug-kind", v); } catch {}
  };
  const [expectHz, setExpectHz] = useState<number>(31.25);
  const [status, setStatus] = useState<"idle" | "connecting" | "connected">("idle");
  const [devName, setDevName] = useState<string>("");
  const [autoAck, setAutoAck] = useState(true);
  const [axisMode, setAxisMode] = useState<"3ax" | "6ax" | "gyro">("3ax");
  const [hasGyro, setHasGyro] = useState(false);
  const showGyro = axisMode === "gyro";
  const [log, setLog] = useState<string[]>([]);
  const [behav, setBehav] = useState<{ cls: number; conf: number; at: number } | null>(null);
  const [info5515, setInfo5515] = useState<Pc5515Info | null>(null);
  const [res5515, setRes5515] = useState<(Pc5515Result & { at: number }) | null>(null);
  const [appRelay, setAppRelay] = useState<{ device_name?: string | null; protocol?: string; auto_ack?: boolean; raw_stream?: boolean; live_07?: boolean; time_synced?: boolean; clock_drift_s?: number | null; board_time_s?: number | null; connected?: boolean } | null>(null);
  const [appSegs, setAppSegs] = useState<Array<{ seq: number; start: number; dur_s: number; cls: number; cls_name?: string; conf: number; flags: number; start_ms: number | null; acked?: boolean }>>([]);
  const [appFrames, setAppFrames] = useState<Array<{ id: number; ts: number; dir: string; cmd: string; len: number; hex: string; summary: string }>>([]);
  const [appFrameFilter, setAppFrameFilter] = useState<"biz" | "all">("biz");
  const [relayCtrl, setRelayCtrl] = useState<{ enabled: boolean; agent_online: boolean; agent_status: string }>({ enabled: false, agent_online: false, agent_status: "offline" });
  const [relayCtrlBusy, setRelayCtrlBusy] = useState(false);
  const appFidRef = useRef(-1);
  const sendSrvCmd = async (body: Record<string, unknown>, okMsg?: string) => {
    try {
      const r = await fetch(`http://${window.location.hostname}:8289/cmd`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (okMsg) message.success(okMsg);
    } catch (e) {
      message.error(`下发指令失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const toggleWinRelay = async (enabled: boolean) => {
    setRelayCtrlBusy(true);
    try {
      const r = await fetch(`http://${window.location.hostname}:8289/relay/control`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json() as { enabled?: boolean; agent_online?: boolean };
      setRelayCtrl((prev) => ({ ...prev, enabled: !!d.enabled, agent_online: d.agent_online ?? prev.agent_online }));
      if (enabled) {
        if (d.agent_online === false) {
          message.warning("已开启推流开关，但 Windows 后台中继当前未在线");
        } else {
          message.success("已通知 Windows 后台开始推流到服务器");
        }
      } else {
        message.info("已停止 Windows 后台推流");
      }
    } catch (e) {
      message.error(`控制推流失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setRelayCtrlBusy(false);
    }
  };
  // 板子 0x07 的历史：跟服务端预测放一条时间轴上比
  const [boardEvents, setBoardEvents] = useState<BoardEvent[]>([]);
  const [segs, setSegs] = useState<PcSegment[]>([]);
  const [rate, setRate] = useState<RateAssess | null>(null);
  const [count, setCount] = useState(0);
  const [recording, setRecording] = useState(false);
  const [noRawHint, setNoRawHint] = useState(false);

  const samples = useRef<Sample[]>([]);
  // 给子组件定时去取：引用固定，子组件的定时器不用每次渲染重建
  const getSamplesStable = useRef(() => samples.current).current;
  const rec = useRef<Sample[] | null>(null);
  // 一键自检在跑的时候不为 null：每个样本 / 每条 0x07 也推一份进去（不受 KEEP_S 裁剪）
  const selfSink = useRef<Sample[] | null>(null);
  const selfBehavSink = useRef<number[] | null>(null);
  const total = useRef(0);
  const server = useRef<BtServer | null>(null);
  const rx = useRef<BtChar | null>(null);
  const lastSeq = useRef(0);
  const baseMs5515 = useRef<number | null>(null);
  const expectHzRef = useRef(expectHz);
  expectHzRef.current = expectHz;
  const plotEl = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const connectedAt = useRef(0);

  const supported = !!bt() && window.isSecureContext;
  const addLog = (s: string) => setLog((l) => [`${new Date().toLocaleTimeString()}  ${s}`, ...l].slice(0, 200));

  useEffect(() => setExpectHz(kind === "pc" ? 31.25 : (kind === "pc5515" || kind === "pc5515_srv") ? 25 : 50), [kind]);

  const write = async (frame: Uint8Array) => {
    const c = rx.current;
    if (!c) return;
    const buf = frame.slice().buffer as ArrayBuffer;   // 拷一份成普通 ArrayBuffer（BufferSource 不收 SharedArrayBuffer 视图）
    try {
      if (c.writeValueWithoutResponse) await c.writeValueWithoutResponse(buf);
      else await c.writeValue(buf);
    } catch (e) {
      addLog(`写入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const timeSync = async () => { await write(buildTimeFrame()); addLog("已下发校时（UTC）"); };

  const push = (s: Sample) => {
    // 设备时间大跳（刚校时把时钟拨了）：评估重新开始
    const prev = samples.current[samples.current.length - 1];
    if (prev && prev.dev != null && s.dev != null && Math.abs(s.dev - prev.dev) > 10_000) {
      samples.current = [];
      addLog(`设备时间跳了 ${((s.dev - prev.dev) / 1000).toFixed(1)} 秒（多半是刚校时），重新统计`);
    }
    samples.current.push(s);
    total.current++;
    if (prev && prev.dev != null && s.dev != null && Math.abs(s.dev - prev.dev) > 10_000) resetSess();
    if (!sess.current.n) { sess.current.host0 = s.host; sess.current.dev0 = s.dev; }
    sess.current.n++;
    sess.current.hostN = s.host;
    sess.current.devN = s.dev;
    if (rec.current) rec.current.push(s);
    if (selfSink.current) selfSink.current.push(s);
    const cut = s.host - KEEP_S * 1000;
    if (samples.current.length > 40000 || samples.current[0].host < cut) {
      let i = 0;
      while (i < samples.current.length && samples.current[i].host < cut) i++;
      samples.current = samples.current.slice(i);
    }
  };

  const onPcNotify = (e: Event) => {
    const dv = (e.target as unknown as BtChar).value!;
    const p = parseFrame(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
    if (!p) return;
    if (p.cmd === CMD.TIME) { void timeSync(); return; }
    if (p.cmd === CMD.RAW) {
      const d = parseDps(p.payload);
      push({ host: performance.now(), dev: d[DP.TS] ?? null, ax: (d[DP.AX] ?? 0) / 1e6, ay: (d[DP.AY] ?? 0) / 1e6, az: (d[DP.AZ] ?? 0) / 1e6 });
      return;
    }
    if (p.cmd === CMD.BEHAVIOR) {
      const d = parseDps(p.payload);
      const ev = { cls: d[DP.CLS] ?? -1, conf: d[DP.CONF] ?? 0, at: d[DP.TS] ?? Date.now() };
      setBehav(ev);
      setBoardEvents((old) => [...old, { ts: ev.at, cls: ev.cls, conf: ev.conf }].slice(-2000));
      selfBehavSink.current?.push(ev.at);
      return;
    }
    if (p.cmd === CMD.SEGMENT) {
      const ss = parseSegments(p.payload);
      if (!ss.length) return;
      setSegs((old) => {
        const by = new Map(old.map((x) => [x.seq, x]));
        for (const x of ss) by.set(x.seq, x);
        return [...by.values()].sort((a, b) => b.seq - a.seq).slice(0, 500);
      });
      lastSeq.current = Math.max(lastSeq.current, ...ss.map((x) => x.seq));
      addLog(`收到 ${ss.length} 条行为片段，最新 seq ${lastSeq.current}`);
      if (autoAckRef.current) void write(buildAckFrame(lastSeq.current));
    }
  };
  const autoAckRef = useRef(autoAck);
  autoAckRef.current = autoAck;

  const writeWithResp = async (frame: Uint8Array) => {
    const c = rx.current;
    if (!c) return;
    const buf = frame.slice().buffer as ArrayBuffer;
    try {
      if (c.writeValueWithResponse) await c.writeValueWithResponse(buf);
      else await c.writeValue(buf);
    } catch (e) {
      addLog(`写入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const on5515Notify = (e: Event) => {
    const dv = (e.target as unknown as BtChar).value!;
    const f = parse5515Frame(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
    if (!f) return;
    if (f.type === "info") {
      setInfo5515(f.info);
      addLog(`5515 信息帧：ch=${f.info.nCh} t=${f.info.nT} cls=${f.info.nClasses} hop=${f.info.hop} in_scale=${f.info.inScale.toPrecision(5)} out_scale=${f.info.outScale.toPrecision(5)} zp=${f.info.outZp}`);
      return;
    }
    if (f.type === "result") {
      const now = Date.now();
      setRes5515({ ...f.result, at: now });
      const mappedCls = PC5515.CLASS_TO_BOARD_CLS[f.result.cls] ?? -1;
      const confPct = Math.round(f.result.conf * 100);
      setBoardEvents((old) => [...old, { ts: now, cls: mappedCls, conf: confPct }].slice(-2000));
      selfBehavSink.current?.push(now);
      return;
    }
    if (f.type === "imu") {
      const host = performance.now();
      const dtMs = 1000 / (expectHzRef.current || 25);
      for (const sm of f.samples) {
        if (baseMs5515.current == null) {
          baseMs5515.current = Date.now() - sm.tick * dtMs;
        }
        const dev = Math.round(baseMs5515.current + sm.tick * dtMs);
        push({ host, dev, ax: sm.ax, ay: sm.ay, az: sm.az });
      }
    }
  };

  const witStream = useRef(new WitStream());
  const [witBat, setWitBat] = useState<WitBatteryInfo | null>(null);
  interface WitCurvePt { ts: number; t: string; volts: number; pct: number | null; raw: number | null; hz: number }
  interface WitSrvStatus {
    online: boolean; enabled?: boolean; device_name: string; mac: string; connected: boolean; hz: number;
    battery_pct: number | null; battery_volts: number | null; battery_raw: number | null;
    uptime_s: number; samples: number[][]; curve: WitCurvePt[]; curve_count: number;
  }
  const [witSrv, setWitSrv] = useState<WitSrvStatus | null>(null);
  const [witCtrlBusy, setWitCtrlBusy] = useState(false);
  const toggleWitRelay = async (enabled: boolean) => {
    setWitCtrlBusy(true);
    try {
      const r = await fetch("/api/v1/collector/wit-debug/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (r.ok) {
        setWitSrv((old) => (old ? { ...old, enabled, connected: enabled ? old.connected : false, hz: enabled ? old.hz : 0 } : old));
      }
    } finally {
      setWitCtrlBusy(false);
    }
  };
  useEffect(() => {
    if (kind !== "wit_srv") return;
    let alive = true;
    const poll = async () => {
      try {
        const r = await fetch("/api/v1/collector/wit-debug/status?since_hours=48");
        if (!r.ok) return;
        const j = await r.json() as { data?: WitSrvStatus };
        if (!alive || !j.data) return;
        setWitSrv(j.data);
        if (j.data.online && j.data.samples?.length) {
          const now = performance.now();
          const arr = j.data.samples;
          const dt = 1000 / Math.max(10, j.data.hz || 50);
          samples.current = arr.map((row, idx) => ({
            host: now - (arr.length - 1 - idx) * dt,
            dev: null,
            ax: row[0] ?? 0, ay: row[1] ?? 0, az: row[2] ?? 0,
            gx: row[3], gy: row[4], gz: row[5],
          }));
        }
      } catch { /* ignore */ }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 1000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [kind]);
  const witPrevVolts = useRef<number | null>(null);
  const readWitBattery = async () => {
    if (!rx.current) { addLog("当前 WitMotion 未找到写通道（ffe9），无法查询电量"); return; }
    try {
      const c = rx.current as unknown as { writeValueWithoutResponse?: (v: BufferSource) => Promise<void>; writeValue?: (v: BufferSource) => Promise<void> };
      if (c.writeValueWithoutResponse) await c.writeValueWithoutResponse(WIT.CMD_READ_BATTERY);
      else if (c.writeValue) await c.writeValue(WIT.CMD_READ_BATTERY);
      addLog("已发送 WitMotion 电量查询指令 (FF AA 27 64 00)");
    } catch (e: unknown) {
      addLog(`电量查询失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const onWitNotify = (e: Event) => {
    const dv = (e.target as unknown as BtChar).value!;
    for (const s of witStream.current.feed(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength))) {
      // WitMotion 自己的时间不准，不用：时间一律用接收端的（dev 留空，采样率 / 自检都按接收端时间算）
      push({ host: performance.now(), dev: null, ax: s.acc[0], ay: s.acc[1], az: s.acc[2], gx: s.gyro[0], gy: s.gyro[1], gz: s.gyro[2] });
    }
  };

  const device = useRef<BtDevice | null>(null);
  const userClosed = useRef(false);
  const [autoReconnect, setAutoReconnect] = useState(true);
  const autoReconnectRef = useRef(autoReconnect);
  autoReconnectRef.current = autoReconnect;
  // 整次连接：真实时间里收了多少个、设备时间走了多久——分清「传感器真的慢」还是「设备时间戳算得不对」
  const sess = useRef<{ n: number; host0: number; hostN: number; dev0: number | null; devN: number | null }>({ n: 0, host0: 0, hostN: 0, dev0: null, devN: null });
  const [sessView, setSessView] = useState<typeof sess.current | null>(null);
  const [sessEpoch, setSessEpoch] = useState(0);
  const resetSess = () => { sess.current = { n: 0, host0: 0, hostN: 0, dev0: null, devN: null }; setSessEpoch((e) => e + 1); };

  // 回调每次渲染都是新函数；监听挂的是这两个固定的转发函数，同一个特征只挂一次——
  // 重连时浏览器可能给回同一个特征对象，再挂一次每个样本就收两遍（全是 0 ms 间隔）
  const pcRef = useRef(onPcNotify);
  pcRef.current = onPcNotify;
  const pc5515Ref = useRef(on5515Notify);
  pc5515Ref.current = on5515Notify;
  const witRef = useRef(onWitNotify);
  witRef.current = onWitNotify;
  const pcHandler = useRef((e: Event) => pcRef.current(e)).current;
  const pc5515Handler = useRef((e: Event) => pc5515Ref.current(e)).current;
  const witHandler = useRef((e: Event) => witRef.current(e)).current;
  const hooked = useRef(new WeakSet<object>());
  const listen = async (c: BtChar, h: (e: Event) => void) => {
    if (!hooked.current.has(c)) {
      c.addEventListener("characteristicvaluechanged", h);
      hooked.current.add(c);
    }
    await c.startNotifications();
  };

  /** 连 GATT + 订阅；断线自动重连也走这里（不再弹选择框） */
  const attach = async (dev: BtDevice) => {
    const srv = await dev.gatt!.connect();
    server.current = srv;
    samples.current = [];
    resetSess();
    connectedAt.current = performance.now();
    if (kind === "pc") {
      const svc = await srv.getPrimaryService(PC.service);
      rx.current = await svc.getCharacteristic(PC.rx);
      const tx = await svc.getCharacteristic(PC.tx);
      await listen(tx, pcHandler);
      try {
        const tx2 = await svc.getCharacteristic(PC.tx2);
        await listen(tx2, pcHandler);
      } catch {
        addLog("TX2（0203）订阅不了：这个固件可能没开原始采样镜像");
      }
      await timeSync();
    } else if (kind === "pc5515") {
      const svc = await srv.getPrimaryService(PC5515.service);
      rx.current = await svc.getCharacteristic(PC5515.rx);
      const tx = await svc.getCharacteristic(PC5515.tx);
      await listen(tx, pc5515Handler);
      await writeWithResp(Uint8Array.from([PC5515.CMD.WINDOW_STREAM, 0]));
      await writeWithResp(Uint8Array.from([PC5515.CMD.RESULT_STREAM, 1]));
      await writeWithResp(Uint8Array.from([PC5515.CMD.IMU_STREAM, 1]));
      await writeWithResp(Uint8Array.from([PC5515.CMD.REQUEST_INFO, 0]));
      addLog("已开启 5515 原始 IMU 流 + 实时推理结果流");
    } else {
      rx.current = null;
      setWitBat(null);
      witPrevVolts.current = null;
      const ws = new WitStream();
      ws.onBattery = (info) => {
        const prev = witPrevVolts.current;
        const rising = prev !== null && info.volts - prev >= 0.03;
        witPrevVolts.current = info.volts;
        const finalInfo: WitBatteryInfo = { ...info, chargingHint: info.chargingHint || rising };
        setWitBat(finalInfo);
        addLog(`WitMotion 电量: ${finalInfo.pct}% (${finalInfo.volts.toFixed(2)}V, raw=${finalInfo.raw}${finalInfo.chargingHint ? ", 疑似充电中" : ""}) [${finalInfo.hex}]`);
      };
      witStream.current = ws;
      let ok = false;
      for (const su of WIT.services) {
        try {
          const svc = await srv.getPrimaryService(su);
          for (const c of await svc.getCharacteristics()) {
            if (c.properties.notify) {
              await listen(c, witHandler);
              ok = true;
            }
            const props = c.properties as unknown as { write?: boolean; writeWithoutResponse?: boolean };
            if (!rx.current && (props.write || props.writeWithoutResponse)) {
              rx.current = c;
            }
          }
        } catch { /* 这个服务没有，试下一个 */ }
      }
      if (!ok) throw new Error("没找到 WitMotion 的数据通道（ffe5 / ffe0 服务）");
      if (rx.current) {
        setTimeout(() => { void readWitBattery(); }, 600);
      }
    }
    setStatus("connected");
    addLog(`已连接 ${dev.name || dev.id}`);
  };

  const onDisconnected = async () => {
    setStatus("idle");
    if (userClosed.current || !autoReconnectRef.current || !device.current) { addLog("设备断开了"); return; }
    // 信号弱时常常掉：同一个设备直接重连，不用重新选
    for (let i = 1; i <= 8 && !userClosed.current; i++) {
      addLog(`设备断开了，第 ${i} 次重连…`);
      setStatus("connecting");
      try {
        await attach(device.current);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, Math.min(8000, 1000 * i)));
      }
    }
    setStatus("idle");
    addLog("重连不上：靠近一点再点「连接设备」");
  };

  const useDevice = async (dev: BtDevice) => {
    device.current = dev;
    userClosed.current = false;
    setDevName(dev.name || dev.id);
    try { localStorage.setItem(LAST_KEY, JSON.stringify({ kind, id: dev.id, name: dev.name })); } catch { /* ignore */ }
    dev.addEventListener("gattserverdisconnected", () => { void onDisconnected(); });
    total.current = 0;
    lastSeq.current = 0;
    setSegs([]);
    setBehav(null);
    setInfo5515(null);
    setRes5515(null);
    baseMs5515.current = null;
    setBoardEvents([]);
    setNoRawHint(false);
    await attach(dev);
  };

  const connect = async () => {
    const b = bt();
    if (!b) return;
    setStatus("connecting");
    try {
      const dev = await b.requestDevice(
        kind === "pc"
          ? { filters: [{ namePrefix: "HICC" }, { services: [PC.service] }], optionalServices: [PC.service] }
          : kind === "pc5515"
            ? { filters: [{ namePrefix: "CNN" }, { services: [PC5515.service] }], optionalServices: [PC5515.service] }
            : { filters: [{ namePrefix: "WT" }], optionalServices: WIT.services }
      );
      await useDevice(dev);
    } catch (e) {
      setStatus("idle");
      const msg = e instanceof Error ? e.message : String(e);
      if (!/cancel/i.test(msg)) message.error(`连接失败：${msg}`);
    }
  };

  // 上次连过的设备：浏览器支持 getDevices 时直接连，不弹选择框
  const last = (() => { try { return JSON.parse(localStorage.getItem(LAST_KEY) || "null") as { kind: Kind; id: string; name?: string } | null; } catch { return null; } })();
  const canQuick = !!bt()?.getDevices && !!last && last.kind === kind;
  const connectLast = async (silent = false) => {
    const b = bt();
    if (!b?.getDevices || !last) return;
    setStatus("connecting");
    try {
      const dev = (await b.getDevices()).find((d) => d.id === last.id);
      if (!dev) throw new Error("浏览器里找不到上次那个设备的授权，用「连接设备」重新选一次");
      try {
        await useDevice(dev);
      } catch (e) {
        // 刚打开页面时浏览器还没「看见」它：等它的广播（最多 20 秒），收到再连
        if (!dev.watchAdvertisements) throw e;
        addLog(`等 ${dev.name ?? "设备"} 的广播…`);
        await dev.watchAdvertisements();
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error("20 秒没收到它的广播：设备在不在旁边、开没开")), 20000);
          const on = () => { window.clearTimeout(timer); dev.removeEventListener?.("advertisementreceived", on); resolve(); };
          dev.addEventListener("advertisementreceived", on);
        });
        await useDevice(dev);
      }
    } catch (e) {
      setStatus("idle");
      const msg = e instanceof Error ? e.message : String(e);
      if (silent) addLog(`自动连上次的设备没成：${msg}`);
      else message.error(`连不上：${msg}`);
    }
  };

  // 刷新 / 重新打开页面：蓝牙连接跟着页面没了（浏览器的规定，网页留不住）。
  // 浏览器支持 getDevices 时自动连回上次那个，不用再选
  const [autoOpen, setAutoOpenState] = useState(() => { try { return localStorage.getItem("smart-label:ble-auto-open") !== "0"; } catch { return true; } });
  const setAutoOpen = (v: boolean) => { setAutoOpenState(v); try { localStorage.setItem("smart-label:ble-auto-open", v ? "1" : "0"); } catch { /* ignore */ } };
  const triedAuto = useRef(false);
  useEffect(() => {
    if (triedAuto.current || !supported || !last || !bt()?.getDevices || !autoOpen) return;
    if (last.kind !== kind) { setKind(last.kind); return; }   // 先切到上次的设备类型，切过去这个 effect 再跑一次
    triedAuto.current = true;
    void connectLast(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);
  // 连着的时候刷新 / 关页面先问一句
  useEffect(() => {
    if (status !== "connected") return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [status]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("smart-label:ble-status", { detail: { connected: status === "connected", devName } }));
  }, [status, devName]);

  const disconnect = () => { userClosed.current = true; server.current?.disconnect(); setStatus("idle"); };
  // 5515 服务器实时流模式：每秒自动从 8289 端口增量拉取 pc/recv.py 推上来的数据，完全无需浏览器蓝牙弹窗
  const srvCursor = useRef<{ session: string; seq: number; win: number }>({ session: "", seq: -1, win: -1 });
  const [srvStreamActive, setSrvStreamActive] = useState(false);
  useEffect(() => {
    if (kind !== "pc5515_srv") {
      setSrvStreamActive(false);
      return;
    }
    let alive = true;
    srvCursor.current = { session: "", seq: -1, win: -1 };
    baseMs5515.current = null;
    samples.current = [];
    total.current = 0;
    resetSess();
    setBoardEvents([]);
    setRes5515(null);
    setInfo5515(null);
    const streamBase = `http://${window.location.hostname}:8289`;
    const poll = async () => {
      try {
        const cur = srvCursor.current;
        const url = `${streamBase}/since?seq=${cur.seq}&win=${cur.win}&fid=${appFidRef.current}&session=${encodeURIComponent(cur.session)}`;
        const r = await fetch(url);
        if (!alive || !r.ok) return;
        const d = await r.json() as {
          ok?: boolean; session?: string | null; active?: boolean;
          info?: { out_scale?: number; out_zp?: number; n_ch?: number; n_t?: number; n_classes?: number; in_scale?: number; hop?: number } | null;
          imu?: Array<{ seq: number; tick: number; ax_g?: number; ay_g?: number; az_g?: number; ax?: number; ay?: number; az?: number; ts?: number }>;
          results?: Array<{ window: number; class_id: number; src: string; conf: number; probs: number[]; ts?: number }>;
          segments?: Array<{ seq: number; start: number; dur_s: number; cls: number; cls_name?: string; conf: number; flags: number; start_ms: number | null; acked?: boolean }>;
          frames?: Array<{ id: number; ts: number; dir: string; cmd: string; len: number; hex: string; summary: string }>;
          relay?: { device_name?: string | null; protocol?: string; auto_ack?: boolean; raw_stream?: boolean; live_07?: boolean; time_synced?: boolean; clock_drift_s?: number | null; board_time_s?: number | null; connected?: boolean } | null;
          relay_control?: { enabled: boolean; agent_online: boolean; agent_status: string } | null;
        };
        if (!alive) return;
        const act = !!d.active;
        setSrvStreamActive(act);
        setStatus(act ? "connected" : "idle");
        if (act) setDevName(d.relay?.device_name ? `${d.relay.device_name} (实时流)` : "5515 (实时流)");
        if (d.relay) setAppRelay(d.relay);
        if (d.relay_control) setRelayCtrl(d.relay_control);
        if (d.segments) {
          setAppSegs(d.segments);
          setSegs(d.segments.map((sg) => ({
            seq: sg.seq, start: sg.start, durS: sg.dur_s,
            cls: PC5515.CLASS_TO_BOARD_CLS[sg.cls] ?? sg.cls,
            conf: sg.conf, flags: sg.flags, startMs: sg.start_ms,
          })));
        }
        if (d.frames && d.frames.length) {
          appFidRef.current = d.frames[d.frames.length - 1].id;
          setAppFrames((old) => [...d.frames!.slice().reverse(), ...old].slice(0, 120));
        }
        if (d.session && d.session !== cur.session) {
          cur.session = d.session;
          cur.seq = -1;
          cur.win = -1;
          appFidRef.current = -1;
          baseMs5515.current = null;
          samples.current = [];
          total.current = 0;
          resetSess();
          setBoardEvents([]);
          setAppFrames([]);
          addLog(`已接入 5515 服务器实时流：${d.session}`);
        }
        if (d.info && d.info.out_scale != null) {
          setInfo5515({
            outScale: d.info.out_scale,
            outZp: d.info.out_zp ?? 0,
            nCh: d.info.n_ch ?? 5,
            nT: d.info.n_t ?? 100,
            nClasses: d.info.n_classes ?? 4,
            inScale: d.info.in_scale ?? 1,
            hop: d.info.hop ?? 24,
          });
        }
        const host = performance.now();
        const dtMs = 1000 / (expectHzRef.current || 25);
        for (const sm of d.imu ?? []) {
          if (baseMs5515.current == null) {
            const tsMs = sm.ts ? sm.ts * 1000 : Date.now();
            baseMs5515.current = tsMs - sm.tick * dtMs;
          }
          const dev = Math.round(baseMs5515.current + sm.tick * dtMs);
          const ax = sm.ax_g ?? sm.ax ?? 0;
          const ay = sm.ay_g ?? sm.ay ?? 0;
          const az = sm.az_g ?? sm.az ?? 0;
          push({ host, dev, ax, ay, az });
          if (sm.seq > cur.seq) cur.seq = sm.seq;
        }
        for (const rs of d.results ?? []) {
          const at = rs.ts ? Math.round(rs.ts * 1000) : Date.now();
          setRes5515({
            winIdx: rs.window,
            cls: rs.class_id,
            src: rs.src === "gate" ? "gate" : "cnn",
            conf: rs.conf,
            scores: [0, 0, 0, 0],
            probs: rs.probs,
            at,
          });
          const mappedCls = PC5515.CLASS_TO_BOARD_CLS[rs.class_id] ?? -1;
          setBoardEvents((old) => [...old, { ts: at, cls: mappedCls, conf: Math.round(rs.conf * 100) }].slice(-2000));
          selfBehavSink.current?.push(at);
          if (rs.window > cur.win) cur.win = rs.window;
        }
      } catch {
        if (alive) {
          setSrvStreamActive(false);
          setStatus("idle");
        }
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 1000);
    return () => { alive = false; window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  useEffect(() => () => { userClosed.current = true; server.current?.disconnect(); }, []);

  // 每秒评估一次 + 刷新波形（不在每个样本上重画）
  useEffect(() => {
    const t = window.setInterval(() => {
      const now = performance.now();
      const win = samples.current.filter((s) => s.host >= now - 5000);
      setCount(total.current);
      const withDev = win.filter((s) => s.dev != null);
      setRate(withDev.length >= 3
        ? assessRate(withDev.map((s) => s.dev!), withDev.map((s) => s.host), expectHz)
        : win.length >= 3 ? { ...assessRate(win.map((s) => s.host), win.map((s) => s.host), expectHz), problems: ["设备没带时间戳，下面按浏览器收到的时间算（蓝牙成批送，间隔会偏乱）"] } : null);
      if (kind === "pc" && status === "connected" && total.current === 0 && now - connectedAt.current > 6000) setNoRawHint(true);
      const u = plot.current;
      // 横轴按设备时间戳（有的话）：蓝牙一批一批到，按浏览器收到的时间画，一批挤在一点、批与批之间连成直线
      const lastS = samples.current[samples.current.length - 1];
      const byDev = !!lastS && lastS.dev != null;
      const pts = byDev
        ? samples.current.filter((s) => s.dev != null && s.dev >= lastS.dev! - PLOT_S * 1000)
        : samples.current.filter((s) => s.host >= now - PLOT_S * 1000);
      const gyroPresent = pts.some((s) => s.gx != null || s.gy != null || s.gz != null);
      setHasGyro(gyroPresent);
      setSessView({ ...sess.current });
      if (u) {
        const xs = pts.map((s) => (byDev ? (s.dev! - lastS.dev!) / 1000 : (s.host - now) / 1000));
        if (axisMode === "6ax" && gyroPresent) {
          u.setData([
            xs,
            pts.map((s) => s.ax),
            pts.map((s) => s.ay),
            pts.map((s) => s.az),
            pts.map((s) => s.gx ?? 0),
            pts.map((s) => s.gy ?? 0),
            pts.map((s) => s.gz ?? 0),
          ]);
        } else {
          const g = showGyro && gyroPresent;
          u.setData([xs, pts.map((s) => (g ? s.gx ?? 0 : s.ax)), pts.map((s) => (g ? s.gy ?? 0 : s.ay)), pts.map((s) => (g ? s.gz ?? 0 : s.az))]);
        }
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [expectHz, kind, status, showGyro, axisMode]);

  useEffect(() => {
    if (!plotEl.current) return;
    const is6 = axisMode === "6ax" && hasGyro;
    const u = new uPlot({
      width: plotEl.current.clientWidth || 800, height: 240, legend: { show: true },
      scales: is6
        ? { x: { time: false, range: [-PLOT_S, 0] }, y: { auto: true }, gy: { auto: true } }
        : { x: { time: false, range: [-PLOT_S, 0] } },
      axes: is6
        ? [
            { stroke: token.colorTextSecondary, grid: { stroke: token.colorBorderSecondary } },
            { scale: "y", stroke: token.colorTextSecondary, grid: { stroke: token.colorBorderSecondary }, size: 46 },
            { scale: "gy", side: 1, stroke: "#ffa940", grid: { show: false }, size: 54 },
          ]
        : [
            { stroke: token.colorTextSecondary, grid: { stroke: token.colorBorderSecondary } },
            { stroke: token.colorTextSecondary, grid: { stroke: token.colorBorderSecondary } },
          ],
      series: is6
        ? [
            { label: "秒" },
            { label: "AX", stroke: "#ff7875", width: 1.5, scale: "y" },
            { label: "AY", stroke: "#95de64", width: 1.5, scale: "y" },
            { label: "AZ", stroke: "#69b1ff", width: 1.5, scale: "y" },
            { label: "GX", stroke: "#ffa940", width: 1.2, dash: [4, 3], scale: "gy" },
            { label: "GY", stroke: "#b37feb", width: 1.2, dash: [4, 3], scale: "gy" },
            { label: "GZ", stroke: "#36cfc9", width: 1.2, dash: [4, 3], scale: "gy" },
          ]
        : [
            { label: "秒" },
            { label: "X", stroke: "#ff7875", width: 1.5 },
            { label: "Y", stroke: "#95de64", width: 1.5 },
            { label: "Z", stroke: "#69b1ff", width: 1.5 },
          ],
    }, is6 ? [[], [], [], [], [], [], []] : [[], [], [], []], plotEl.current);
    plot.current = u;
    const ro = new ResizeObserver(() => u.setSize({ width: plotEl.current!.clientWidth, height: 240 }));
    ro.observe(plotEl.current);
    return () => { ro.disconnect(); u.destroy(); plot.current = null; };
  }, [token.colorTextSecondary, token.colorBorderSecondary, axisMode, hasGyro]);

  const download = () => {
    const rows = rec.current ?? [];
    rec.current = null;
    setRecording(false);
    if (!rows.length) { message.info("没录到数据"); return; }
    const head = kind !== "wit" ? "t_dev_ms,ax_g,ay_g,az_g,t_host_ms" : "t_chip_ms,ax_g,ay_g,az_g,gx_dps,gy_dps,gz_dps,t_host_ms";
    const t0 = performance.timeOrigin;
    const lines = rows.map((s) => kind !== "wit"
      ? `${s.dev ?? ""},${s.ax.toFixed(4)},${s.ay.toFixed(4)},${s.az.toFixed(4)},${Math.round(t0 + s.host)}`
      : `${s.dev ?? ""},${s.ax.toFixed(4)},${s.ay.toFixed(4)},${s.az.toFixed(4)},${s.gx?.toFixed(2)},${s.gy?.toFixed(2)},${s.gz?.toFixed(2)},${Math.round(t0 + s.host)}`);
    const blob = new Blob([[head, ...lines].join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(devName || kind).replace(/[^\w-]/g, "_")}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const flagUrl = "chrome://flags/#unsafely-treat-insecure-origin-as-secure";
  const segCols = useMemo(() => [
    { title: "seq", dataIndex: "seq", width: 80 },
    { title: "开始", render: (_: unknown, s: PcSegment) => (s.startMs == null ? <Tag>时间未知</Tag> : new Date(s.startMs).toLocaleString()) },
    { title: "时长", render: (_: unknown, s: PcSegment) => `${s.durS.toFixed(1)} s` },
    { title: "类别", render: (_: unknown, s: PcSegment) => <Tag>{BEHAV_NAMES[s.cls] ?? `?${s.cls}`}</Tag> },
    { title: "置信度", dataIndex: "conf", render: (v: number) => `${v}%` },
  ], []);

  return (
    <div>
      <Space wrap style={{ marginBottom: 12 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>设备调试</Typography.Title>
        <Segmented value={kind} onChange={(v) => setKind(v as Kind)} disabled={status !== "idle" && kind !== "pc5515_srv" && kind !== "wit_srv"}
          options={[
            { value: "pc", label: "自制项圈 5513" },
            { value: "pc5515", label: "自制项圈 5515" },
            { value: "pc5515_srv", label: "5515 实时流" },
            { value: "wit", label: "WitMotion" },
            { value: "wit_srv", label: "WitMotion 实时流" },
          ]} />
        {kind === "pc5515_srv" ? (
          <Space size={8} wrap>
            {relayCtrl.enabled || srvStreamActive ? (
              <>
                <Button danger loading={relayCtrlBusy} onClick={() => void toggleWinRelay(false)}>停止 Win 推流</Button>
                {srvStreamActive
                  ? <Tag color="success" style={{ margin: 0, padding: "3px 10px", fontSize: 13 }}>● Win 推流在线（{appRelay?.device_name || "HICC_PetCollar"}）</Tag>
                  : <Tag color="processing" style={{ margin: 0, padding: "3px 10px", fontSize: 13 }}>◌ Win 后台正在连接 5515...</Tag>}
              </>
            ) : (
              <>
                <Button type="primary" loading={relayCtrlBusy} onClick={() => void toggleWinRelay(true)}>启动 Win 推流</Button>
                {relayCtrl.agent_online
                  ? <Tag color="default" style={{ margin: 0, padding: "3px 10px", fontSize: 13 }}>○ Windows 后台待机就绪（点按钮即连）</Tag>
                  : <Tag color="warning" style={{ margin: 0, padding: "3px 10px", fontSize: 13 }}>○ Windows 中继未运行</Tag>}
              </>
            )}
          </Space>
              ) : kind === "wit_srv" ? (
          <Space size={8} wrap>
            {witSrv?.enabled === false ? (
              <>
                <Button type="primary" loading={witCtrlBusy} onClick={() => void toggleWitRelay(true)}>连接蓝牙</Button>
                <Tag color="default" style={{ margin: 0, padding: "3px 10px", fontSize: 13 }}>
                  ○ 后台蓝牙已断开（可用官方软件连接调采样率）
                </Tag>
              </>
            ) : (
              <>
                <Button danger loading={witCtrlBusy} onClick={() => void toggleWitRelay(false)}>断开蓝牙</Button>
                {witSrv?.online && witSrv.connected ? (
                  <Tag color="success" style={{ margin: 0, padding: "3px 10px", fontSize: 13 }}>
                    ● Win 后台推流在线（{witSrv.device_name || "WT901"} · {witSrv.hz.toFixed(1)}Hz）
                  </Tag>
                ) : (
                  <Tag color="processing" style={{ margin: 0, padding: "3px 10px", fontSize: 13 }}>
                    ◌ 等待本机 Windows 后台推流连接 WitMotion...
                  </Tag>
                )}
              </>
            )}
            {witSrv?.battery_volts != null && (
              <Tag color={witSrv.battery_pct != null && witSrv.battery_pct <= 20 ? "error" : "blue"} style={{ margin: 0, padding: "3px 10px", fontSize: 13 }}>
                🔋 {witSrv.battery_pct ?? "-"}% · {witSrv.battery_volts.toFixed(2)}V (raw={witSrv.battery_raw})
              </Tag>
            )}
            {witSrv && witSrv.uptime_s > 0 && (
              <Tag style={{ margin: 0, padding: "3px 8px", fontSize: 12 }}>
                已连续运行 {Math.floor(witSrv.uptime_s / 3600)}h {Math.floor((witSrv.uptime_s % 3600) / 60)}m
              </Tag>
            )}
            <Button size="small" href="/api/v1/collector/wit-debug/csv" target="_blank">下载电压曲线 CSV</Button>
          </Space>
        ) : status === "connected"
          ? <Button danger onClick={disconnect}>断开 {devName}</Button>
          : <Button type="primary" loading={status === "connecting"} disabled={!supported} onClick={connect}>连接设备</Button>}
        {status === "idle" && canQuick && (
          <Tooltip title="直接连上次选过的那个，不弹选择框">
            <Button disabled={!supported} onClick={() => connectLast()}>重连 {last?.name ?? "上次的设备"}</Button>
          </Tooltip>
        )}
        <Tooltip title="信号弱掉线时，自动重连同一个设备（不用重新选）">
          <Checkbox checked={autoReconnect} onChange={(e) => setAutoReconnect(e.target.checked)}>掉线自动重连</Checkbox>
        </Tooltip>
        {!!bt()?.getDevices && (
          <Tooltip title="刷新 / 重新打开这页时自动连回上次那个设备">
            <Checkbox checked={autoOpen} onChange={(e) => setAutoOpen(e.target.checked)}>打开页面自动连</Checkbox>
          </Tooltip>
        )}
        {status === "connected" && kind === "pc" && <Button onClick={timeSync}>校时</Button>}
        {status === "connected" && kind === "wit" && (
          <>
            <Button onClick={readWitBattery}>🔋 读电量</Button>
            {witBat && (
              <Tooltip title={`寄存器 0x64 原始值: ${witBat.raw} (${witBat.hex}) · 连续读取电压上升 ≥0.03V 时提示充电中`}>
                <Tag color={witBat.chargingHint ? "processing" : witBat.pct <= 20 ? "error" : witBat.pct <= 40 ? "warning" : "success"} style={{ margin: 0, fontSize: 13, padding: "2px 8px" }}>
                  {witBat.chargingHint ? "⚡ " : "🔋 "}
                  {witBat.pct}% · {witBat.volts.toFixed(2)}V
                  {witBat.chargingHint ? " 疑似充电中" : ""}
                </Tag>
              </Tooltip>
            )}
          </>
        )}
        {status === "connected" && (recording
          ? <Button onClick={download}>停止并下载 CSV（{rec.current?.length ?? 0}）</Button>
          : <Button onClick={() => { rec.current = []; setRecording(true); }}>开始录制</Button>)}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          用这台电脑的蓝牙直接连，数据不经过服务器
        </Typography.Text>
        {/* 刷新会断开的说明收进问号：常驻一大块横幅太占地方，用一次就知道了 */}
        {supported && !bt()?.getDevices && (
          <Popover placement="bottomLeft" trigger={["hover", "click"]} title="刷新页面蓝牙会断开"
            content={<div style={{ maxWidth: 420, fontSize: 12, lineHeight: 1.8 }}>
              浏览器规定连接跟着页面走，默认刷新后要重新选设备。<br />
              想刷新后自动连回上次的设备：Chrome 打开<br />
              <Typography.Text copyable code style={{ fontSize: 12 }}>chrome://flags/#enable-web-bluetooth-new-permissions-backend</Typography.Text><br />
              选 Enabled，重启浏览器。
            </div>}>
            <QuestionCircleOutlined style={{ color: token.colorTextTertiary, cursor: "pointer" }} />
          </Popover>
        )}
      </Space>
      {kind === "wit_srv" && (
        <Card
          size="small"
          title={`📈 WitMotion 电量 / 电压衰减标定曲线（每分钟自动落盘，共 ${witSrv?.curve_count ?? 0} 点 · 刷新/切页不断连）`}
          style={{ marginBottom: 12 }}
          extra={witSrv?.curve && witSrv.curve.length > 0 ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              起点 {witSrv.curve[0].t} ({witSrv.curve[0].volts.toFixed(2)}V) → 最新 {witSrv.curve[witSrv.curve.length - 1].t} ({witSrv.curve[witSrv.curve.length - 1].volts.toFixed(2)}V)
            </Typography.Text>
          ) : null}
        >
          {witSrv?.curve && witSrv.curve.length >= 2 ? (() => {
            const pts = witSrv.curve;
            const vs = pts.map((p) => p.volts);
            const vMin = Math.min(3.3, Math.floor((Math.min(...vs) - 0.05) * 10) / 10);
            const vMax = Math.max(4.5, Math.ceil((Math.max(...vs) + 0.05) * 10) / 10);
            const W = 900, H = 150, padL = 44, padR = 14, padT = 12, padB = 24;
            const toX = (i: number) => padL + (i / Math.max(1, pts.length - 1)) * (W - padL - padR);
            const toY = (v: number) => padT + (1 - (v - vMin) / Math.max(0.1, vMax - vMin)) * (H - padT - padB);
            const poly = pts.map((p, i) => `${toX(i).toFixed(1)},${toY(p.volts).toFixed(1)}`).join(" ");
            const ticks = [vMin, (vMin + vMax) / 2, vMax];
            return (
              <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: 155, display: "block" }}>
                {ticks.map((tv, idx) => (
                  <g key={idx}>
                    <line x1={padL} y1={toY(tv)} x2={W - padR} y2={toY(tv)} stroke="#303030" strokeDasharray="3 3" />
                    <text x={padL - 6} y={toY(tv) + 4} textAnchor="end" fontSize="11" fill="#888">{tv.toFixed(2)}V</text>
                  </g>
                ))}
                <polyline fill="none" stroke="#52c41a" strokeWidth="2.2" points={poly} />
                <text x={padL} y={H - 5} fontSize="10" fill="#888">{pts[0].t}</text>
                <text x={W - padR} y={H - 5} textAnchor="end" fontSize="10" fill="#888">{pts[pts.length - 1].t}</text>
              </svg>
            );
          })() : (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              已开始记录，等待第 2 分钟数据点自动绘出衰减曲线（当前电压：{witSrv?.battery_volts != null ? `${witSrv.battery_volts.toFixed(2)}V` : "读取中..."}）。
            </Typography.Text>
          )}
        </Card>
      )}

      {!supported && kind !== "pc5515_srv" && (
        <Alert type="warning" showIcon style={{ marginBottom: 12 }}
          // http 页面上 Chrome 根本不给 navigator.bluetooth，所以先判是不是 http，别误报成「浏览器不支持」
          message={!window.isSecureContext
            ? "这个地址是 http，Chrome / Edge 默认不让网页用蓝牙，要在这台电脑上设一次"
            : "这个浏览器不支持网页蓝牙：用电脑上的 Chrome 或 Edge 打开"}
          description={!window.isSecureContext ? (
            <div style={{ lineHeight: 1.9 }}>
              <ol style={{ margin: "4px 0 0", paddingLeft: 20 }}>
                <li>新标签页地址栏打开 <Typography.Text copyable code>{flagUrl}</Typography.Text>（Edge 把开头的 chrome 换成 edge）</li>
                <li>页面会直接定位到黄色高亮的「<b>Insecure origins treated as secure</b>」那一项。<b>别填在最上面的搜索框里</b>——
                  在这一项<b>下面的文本框</b>里填 <Typography.Text copyable code>{window.location.origin}</Typography.Text></li>
                <li>这一项右边的下拉选 <b>Enabled</b>，再点右下角 <b>Relaunch</b> 重启浏览器，回到这页</li>
              </ol>
              <div style={{ marginTop: 4 }}>
                找不到这一项：搜索框里搜 <Typography.Text code>insecure</Typography.Text>（不是搜地址）。
                还是没有（新版 Chrome 收起来了）：用命令行启动一份 Chrome，
                <Typography.Text copyable code>{`chrome.exe --unsafely-treat-insecure-origin-as-secure=${window.location.origin} --user-data-dir=%TEMP%\\chrome-ble`}</Typography.Text>
              </div>
              <div style={{ marginTop: 4, opacity: 0.8 }}>以后要所有电脑都免设置，平台改成 https 就行。</div>
            </div>
          ) : undefined} />
      )}


      {/* 两行，每行左右等高（卡片撑满）：卡片是收到数据才出现的，高度一直在变，
          手工挑哪个放哪边迟早又空一块 */}
      <Row gutter={12}>
        <Col xs={24} xl={16} style={{ display: "flex", flexDirection: "column" }}>
          <Card size="small" title={`波形（最近 ${PLOT_S} 秒）`} style={{ flex: 1 }}
            extra={(hasGyro || kind === "wit" || kind === "wit_srv") && (
              <Segmented size="small" value={axisMode} onChange={(v) => setAxisMode(v as "3ax" | "6ax" | "gyro")}
                options={[
                  { value: "3ax", label: "3轴加速度" },
                  { value: "6ax", label: "6轴同显", disabled: !hasGyro },
                  { value: "gyro", label: "3轴角速度", disabled: !hasGyro },
                ]} />
            )}>
            <div ref={plotEl} style={{ width: "100%" }} />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {kind === "pc"
                ? "加速度（g），来自 0x08 原始采样镜像"
                : axisMode === "6ax" && hasGyro
                ? "左轴：加速度 AX/AY/AZ（g，实线） · 右轴：角速度 GX/GY/GZ（°/s，虚线）"
                : showGyro && hasGyro
                ? "角速度（°/s）"
                : "加速度（g）"} · 已收 {count} 个样本
            </Typography.Text>
            {noRawHint && (
              <Alert type="info" showIcon style={{ marginTop: 8 }}
                message="连上了但收不到原始采样（0x08）：正式固件（协议 v2.0）不发，要用 PB_RAW_STREAM=1 编的调试固件。当前行为和行为片段照常能看" />
            )}
          </Card>
        </Col>
        <Col xs={24} xl={8} style={{ display: "flex", flexDirection: "column" }}>
          <Card size="small" title="采样率 / 间隔（最近 5 秒）" style={{ flex: 1 }}
            extra={<Space size={4}><span style={{ fontSize: 12 }}>期望</span>
              <InputNumber size="small" min={1} max={500} step={0.25} value={expectHz} onChange={(v) => v && setExpectHz(v)} style={{ width: 80 }} />
              <span style={{ fontSize: 12 }}>Hz</span></Space>}>
            {!rate ? <Typography.Text type="secondary">还没有数据</Typography.Text> : (
              <>
                <Space size={24} wrap>
                  <Statistic title="采样率" value={rate.rateHz?.toFixed(2) ?? "-"} suffix="Hz"
                    valueStyle={{ color: rate.ok ? token.colorSuccess : token.colorError }} />
                  <Statistic title={`在 ${rate.expectMs.toFixed(1)}±10% ms 内`} value={rate.within10Pct?.toFixed(0) ?? "-"} suffix="%" />
                  <Statistic title="间隔标准差" value={rate.ivStd?.toFixed(1) ?? "-"} suffix="ms" />
                </Space>
                <div style={{ fontSize: 12, marginTop: 8, color: token.colorTextSecondary, lineHeight: 1.8 }}>
                  间隔 均值 {rate.ivMean?.toFixed(1)} · p5 {rate.ivP5?.toFixed(0)} · p95 {rate.ivP95?.toFixed(0)} · 最短 {rate.ivMin?.toFixed(0)} · 最长 {rate.ivMax?.toFixed(0)} ms<br />
                  0 ms {rate.dup} 次 · 大缝 {rate.gaps} 处 · 长短交替 {rate.alternating} 次
                  {rate.hostHz != null && <><br />浏览器收到 {rate.hostHz.toFixed(1)} Hz（蓝牙成批送，只看有没有丢）</>}
                </div>
                <div style={{ marginTop: 8 }}>
                  {rate.ok ? <Tag color="success">正常</Tag> : rate.problems.map((p) => <div key={p}><Tag color="error" style={{ whiteSpace: "normal" }}>{p}</Tag></div>)}
                </div>
              </>
            )}
          </Card>
          {kind === "pc" && (
            <Card size="small" title="当前行为（0x07）" style={{ marginTop: 12 }}>
              {behav ? (
                <Space>
                  <Tag color="purple" style={{ fontSize: 16, padding: "4px 12px" }}>{BEHAV_NAMES[behav.cls] ?? `?${behav.cls}`}</Tag>
                  <span>{behav.conf}%</span>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>{new Date(behav.at).toLocaleTimeString()}</Typography.Text>
                </Space>
              ) : <Typography.Text type="secondary">还没收到（约 5 秒一条）</Typography.Text>}
            </Card>
          )}
          {(kind === "pc5515" || kind === "pc5515_srv") && (
            <Card size="small" title="当前行为（5515 实时推理）" style={{ marginTop: 12 }}>
              {res5515 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <Space wrap>
                    <Tag color={res5515.cls === 3 ? "red" : res5515.cls === 2 ? "orange" : res5515.cls === 1 ? "green" : "default"} style={{ fontSize: 16, padding: "4px 12px" }}>
                      {PC5515.CLASS_NAMES[res5515.cls] ?? `?${res5515.cls}`}
                    </Tag>
                    <Tag color={res5515.src === "gate" ? "blue" : "purple"}>{res5515.src === "gate" ? "gate 门控" : "cnn 模型"}</Tag>
                    <span>{(res5515.conf * 100).toFixed(1)}%</span>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>win #{res5515.winIdx} · {new Date(res5515.at).toLocaleTimeString()}</Typography.Text>
                  </Space>
                  <div style={{ fontSize: 12, color: token.colorTextSecondary }}>
                    概率：{PC5515.CLASS_NAMES.map((n, i) => `${n} ${(res5515.probs[i] * 100).toFixed(1)}%`).join(" · ")}
                  </div>
                  {info5515 && (
                    <div style={{ fontSize: 11, color: token.colorTextTertiary }}>
                      量化信息：ch={info5515.nCh} t={info5515.nT} hop={info5515.hop} in_scale={info5515.inScale.toPrecision(4)} out_scale={info5515.outScale.toPrecision(4)} zp={info5515.outZp}
                    </div>
                  )}
                </div>
              ) : <Typography.Text type="secondary">还没收到（连上后自动开启结果流）</Typography.Text>}
            </Card>
          )}
        </Col>
      </Row>
      <Row gutter={12}>
        <Col xs={24} xl={16} style={{ display: "flex", flexDirection: "column" }}>
          <DeviceClockCompare getSamples={getSamplesStable} epoch={sessEpoch} expectHz={expectHz} isPc={kind === "pc"} style={{ flex: 1 }} />
        </Col>
        <Col xs={24} xl={8} style={{ display: "flex", flexDirection: "column" }}>
          {sessView && sessView.n > 10 && (() => {
            const realS = (sessView.hostN - sessView.host0) / 1000;
            const devS = sessView.dev0 != null && sessView.devN != null ? (sessView.devN - sessView.dev0) / 1000 : null;
            const realHz = realS > 0 ? (sessView.n - 1) / realS : NaN;
            const devHz = devS && devS > 0 ? (sessView.n - 1) / devS : NaN;
            const drift = devS != null && realS > 0 ? (devS / realS - 1) * 100 : NaN;
            return (
              <Card size="small" title="整次连接（真实时间 vs 设备时间）" style={{ marginTop: 12, flex: 1 }}>
                <Space size={24} wrap>
                  <Statistic title="真实时间里每秒收到" value={Number.isFinite(realHz) ? realHz.toFixed(2) : "-"} suffix="个" />
                  <Statistic title="按设备时间戳" value={Number.isFinite(devHz) ? devHz.toFixed(2) : "-"} suffix="Hz" />
                </Space>
                <div style={{ fontSize: 12, marginTop: 6, color: token.colorTextSecondary, lineHeight: 1.8 }}>
                  {sessView.n} 个样本 · 真实 {realS.toFixed(0)} 秒{devS != null ? ` · 设备时间走了 ${devS.toFixed(1)} 秒（${drift >= 0 ? "快" : "慢"} ${Math.abs(drift).toFixed(1)}%）` : ""}
                  <br />两个数接近 = 传感器就是这个速率；真实时间收到的明显多于设备时间戳算的 = 设备时间戳算得不对（比如按错的周期给每个样本插时间）。
                  前十几秒可能是连上后补发的积压，看久一点再下结论
                </div>
              </Card>
            );
          })()}
        </Col>
      </Row>

      <DeviceSelfTest sink={selfSink} behavSink={selfBehavSink} connected={status === "connected"} kind={kind}
        device={devName} expectHz={expectHz} hasRaw={count > 0 && !noRawHint} />
      {kind === "pc" ? (
        <DeviceServerCompare getSamples={() => samples.current} boardEvents={boardEvents} segs={segs} hz={expectHz} connected={status === "connected"} />
      ) : (kind === "pc5515" || kind === "pc5515_srv") ? (
        <DeviceServerCompare board={true} axes={3} preferredModel="train82" boardEvents={boardEvents} segs={segs} hz={expectHz} connected={status === "connected"}
          getSamples={() => samples.current.map((x) => ({ ...x, dev: x.dev ?? performance.timeOrigin + x.host }))} />
      ) : (
        // WitMotion：没有板子的识别结果，只比服务端 / 端侧；时间用接收端的，带角速度（6 轴模型能用上）
        <DeviceServerCompare board={false} axes={6} boardEvents={[]} segs={[]} hz={expectHz} connected={status === "connected"}
          getSamples={() => samples.current.map((x) => ({ ...x, dev: x.dev ?? performance.timeOrigin + x.host }))} />
      )}
      {kind === "pc5515_srv" && (
        <Card
          size="small"
          style={{ marginTop: 12 }}
          title={
            <Space size={8} wrap>
              <span>App 联调模拟器（55 AA 正式协议 · 双向透传）</span>
              <Tag color={appRelay?.connected ? "success" : "default"}>{appRelay?.device_name ?? "未连接"}</Tag>
              <Tag color={appRelay?.time_synced ? "blue" : "warning"}>{appRelay?.time_synced ? "已校时 (UTC)" : "未校时"}</Tag>
              {appRelay?.clock_drift_s != null && (
                <Tooltip title={`板子时钟与本机时间差（正=板子快，负=板子慢）；板子时刻 ${appRelay.board_time_s ? new Date(appRelay.board_time_s * 1000).toLocaleTimeString() : "--"}`}>
                  <Tag color={Math.abs(appRelay.clock_drift_s) < 2 ? "success" : Math.abs(appRelay.clock_drift_s) < 10 ? "warning" : "error"}>
                    时钟差 {appRelay.clock_drift_s >= 0 ? "+" : ""}{appRelay.clock_drift_s.toFixed(1)}s
                  </Tag>
                </Tooltip>
              )}
            </Space>
          }
          extra={
            <Space size={12} wrap>
              <Button size="small" type="primary" ghost onClick={() => void sendSrvCmd({ type: "time_sync" }, "已下发 0x06 校时")}>
                下发 0x06 校时
              </Button>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>自动确认 0x0A</Typography.Text>
                <Switch size="small" checked={appRelay?.auto_ack ?? true}
                  onChange={(v) => void sendSrvCmd({ type: "set_auto_ack", enabled: v }, v ? "已开启自动确认 0x0A" : "已关闭自动确认（可测试断连 Flash 补发）")} />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>调试原始流 0x08 (TX2)</Typography.Text>
                <Switch size="small" checked={appRelay?.raw_stream ?? true}
                  onChange={(v) => void sendSrvCmd({ type: "set_raw_stream", enabled: v }, v ? "已开启 TX2 0x08 原始流（算法调试模式）" : "已关闭 TX2 0x08（纯正式 App 模式）")} />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>每秒 0x07</Typography.Text>
                <Switch size="small" checked={appRelay?.live_07 ?? false}
                  onChange={(v) => {
                    if (v) setAppFrameFilter("all");
                    void sendSrvCmd({ type: "set_live_07", enabled: v }, v ? "已开启每秒 0x07 实时刷屏（算法调试）" : "已切换为仅状态变化发 0x07（省电正式模式）");
                  }} />
              </Space>
            </Space>
          }
        >
          <Row gutter={[12, 12]}>
            <Col xs={24} lg={12}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                <Typography.Text strong style={{ fontSize: 12 }}>0x09 行为片段（Flash 存储 / 断连补发）· {appSegs.length} 条</Typography.Text>
                <Button size="small" type="text" onClick={() => { setAppSegs([]); void sendSrvCmd({ type: "clear_segments" }); }}>清空</Button>
              </div>
              <Table
                size="small"
                rowKey="seq"
                dataSource={appSegs}
                pagination={{ pageSize: 6, size: "small", hideOnSinglePage: true }}
                columns={[
                  { title: "seq", dataIndex: "seq", width: 56 },
                  {
                    title: "开始时间", dataIndex: "start_ms", width: 140,
                    render: (v: number | null, r) => (
                      <Space size={4}>
                        <span>{v ? new Date(v).toLocaleTimeString() : "未知"}</span>
                        <Tag style={{ margin: 0, fontSize: 10 }}>{(r.flags & 1) ? "Unix" : "相对"}</Tag>
                      </Space>
                    ),
                  },
                  { title: "时长", dataIndex: "dur_s", width: 64, render: (v: number) => `${v}s` },
                  {
                    title: "行为", dataIndex: "cls_name", width: 84,
                    render: (v: string, r) => (
                      <Tag color={r.cls === 0 ? "default" : r.cls === 1 ? "blue" : r.cls === 2 ? "green" : "red"} style={{ margin: 0 }}>
                        {v || r.cls}
                      </Tag>
                    ),
                  },
                  { title: "置信度", dataIndex: "conf", width: 60, render: (v: number) => `${v}%` },
                  {
                    title: "0x0A 确认", key: "ack", width: 100,
                    render: (_: unknown, r) => r.acked
                      ? <Tag color="success" style={{ margin: 0 }}>已确认</Tag>
                      : <Button size="small" type="link" style={{ padding: 0 }} onClick={() => void sendSrvCmd({ type: "ack", seq: r.seq }, `已发 0x0A 确认 seq=${r.seq}`)}>发 0x0A 确认</Button>,
                  },
                ]}
              />
            </Col>
            <Col xs={24} lg={12}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6, gap: 8 }}>
                <Typography.Text strong style={{ fontSize: 12 }}>55 AA 00 协议帧抓包（TX / RX）· {appFrames.length} 条</Typography.Text>
                <Space size={6}>
                  <Segmented size="small" value={appFrameFilter} onChange={(v) => setAppFrameFilter(v as "biz" | "all")}
                    options={[{ label: "仅业务包", value: "biz" }, { label: "全部帧", value: "all" }]} />
                  <Button size="small" type="text" onClick={() => { setAppFrames([]); void sendSrvCmd({ type: "clear_frames" }); }}>清空</Button>
                </Space>
              </div>
              <Table
                size="small"
                rowKey="id"
                dataSource={appFrameFilter === "all" ? appFrames : appFrames.filter((f, idx, arr) => f.cmd !== "0x07" || idx === arr.length - 1 || arr[idx + 1]?.cmd !== "0x07" || arr[idx + 1]?.summary !== f.summary)}
                scroll={{ y: 220 }}
                pagination={false}
                columns={[
                  { title: "时刻", dataIndex: "ts", width: 76, render: (v: number) => new Date(v * 1000).toLocaleTimeString() },
                  { title: "方向", dataIndex: "dir", width: 52, render: (v: string) => <Tag color={v === "TX" ? "cyan" : "purple"} style={{ margin: 0 }}>{v}</Tag> },
                  { title: "命令", dataIndex: "cmd", width: 56 },
                  { title: "解析", dataIndex: "summary", ellipsis: true },
                  { title: "原始 Hex", dataIndex: "hex", width: 150, ellipsis: true, render: (v: string) => <Typography.Text code style={{ fontSize: 11 }}>{v}</Typography.Text> },
                ]}
              />
            </Col>
          </Row>
        </Card>
      )}
      {kind === "pc" && (
        <Card size="small" title={`行为片段（0x09）· ${segs.length} 条`} style={{ marginTop: 12 }}
          extra={<Tooltip title="收到就回 0x0A 确认，设备才会释放这些片段；关掉用来验证「不确认会补发」">
            <Checkbox checked={autoAck} onChange={(e) => setAutoAck(e.target.checked)}>自动确认</Checkbox>
          </Tooltip>}>
          <Table size="small" rowKey="seq" dataSource={segs} columns={segCols} pagination={{ pageSize: 20, hideOnSinglePage: true }} />
        </Card>
      )}

      <Card size="small" title="日志" style={{ marginTop: 12 }}>
        <div style={{ maxHeight: 180, overflow: "auto", fontFamily: "ui-monospace, Menlo, Consolas, monospace", fontSize: 12 }}>
          {log.length ? log.map((l, i) => <div key={i}>{l}</div>) : <Typography.Text type="secondary">—</Typography.Text>}
        </div>
      </Card>
    </div>
  );
}
