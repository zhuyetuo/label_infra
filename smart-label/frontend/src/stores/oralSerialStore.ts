/**
 * 口腔口气（H2S）传感器串口全局状态管理（Zustand 单例，独立于页面/Tab 生命周期）。
 *
 * 切换「牙齿识别」内部 Tab 或跳转到平台其他任何路由时，串口连接、定时轮询、
 * 实时曲线缓冲与 CSV 录制均在后台持续运行，不中断、不丢帧。
 */
import { create } from "zustand";

export type SerialMode = "webserial" | "bridge";

export interface OralSample {
  ts: number;          // epoch ms
  timeStr: string;     // HH:mm:ss
  df12: number;        // 主浓度字段 DF1-DF2
  df34: number;        // 备用字段 DF3-DF4
  tempC: number;       // 温度 °C (DF5-DF6 * 0.1)
  rhPct: number;       // 湿度 %RH (DF7-DF8 * 0.1)
  checksumOk: boolean;
  rawHex: string;
}

export interface SerialLogEntry {
  ts: number;
  timeStr: string;
  dir: "TX" | "RX" | "SYS";
  hex: string;
  note?: string;
  checksumOk?: boolean;
}

const MAX_SAMPLES = 3600; // 1Hz 下保留最近 1 小时
const MAX_LOGS = 300;
const AUTO_KEY = "oral_serial_auto_connect";
const BAUD_KEY = "oral_serial_baud";
const INTERVAL_KEY = "oral_serial_interval_ms";

function _savePref(key: string, val: string | null) {
  try {
    if (val === null) localStorage.removeItem(key);
    else localStorage.setItem(key, val);
  } catch {
    // ignore storage errors
  }
}

function _loadNum(key: string, fallback: number): number {
  try {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch {
    return fallback;
  }
}

const CMD_READ = new Uint8Array([0x11, 0x01, 0x01, 0xed]);
const CMD_SW_VER = new Uint8Array([0x11, 0x01, 0x1e, 0xd0]);
const CMD_INFO = new Uint8Array([0x11, 0x01, 0x1f, 0xcf]);

export function bytesToHex(data: Uint8Array): string {
  return Array.from(data)
    .map((b) => b.toString(16).toUpperCase().padStart(2, "0"))
    .join(" ");
}

export function checksum256Complement(payload: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < payload.length; i++) sum = (sum + payload[i]) & 0xff;
  return (0x100 - sum) & 0xff;
}

function nowTimeStr(ts = Date.now()): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// 模块级硬件句柄（不随 React 组件卸载而销毁）
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _port: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _reader: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _writer: any = null;
let _readLoopActive = false;
let _rxBuffer: number[] = [];
let _pollTimer: number | null = null;
let _ws: WebSocket | null = null;

interface OralSerialState {
  mode: SerialMode;
  baudRate: number;
  intervalMs: number;
  bridgeUrl: string;
  connected: boolean;
  connecting: boolean;
  polling: boolean;
  recording: boolean;
  portLabel: string;
  swVersion: string;
  error: string | null;
  lastSample: OralSample | null;
  samples: OralSample[];
  recordedSamples: OralSample[];
  logs: SerialLogEntry[];
  rxBytes: number;
  txBytes: number;
  badChecksumCount: number;
  setMode: (mode: SerialMode) => void;
  setBaudRate: (baud: number) => void;
  setIntervalMs: (ms: number) => void;
  setBridgeUrl: (url: string) => void;
  connect: () => Promise<void>;
  tryAutoReconnect: () => Promise<void>;
  disconnect: (manual?: boolean) => Promise<void>;
  startPolling: () => void;
  stopPolling: () => void;
  readOnce: () => Promise<void>;
  queryVersion: () => Promise<void>;
  queryInfo: () => Promise<void>;
  startRecording: () => void;
  stopRecording: () => void;
  clearData: () => void;
  clearLogs: () => void;
  exportCsv: () => void;
  _appendLog: (entry: Omit<SerialLogEntry, "ts" | "timeStr">) => void;
  _handleFrame: (frame: Uint8Array) => void;
}

function _parseAndExtractFrames(store: () => OralSerialState) {
  while (_rxBuffer.length >= 2) {
    if (_rxBuffer[0] !== 0x16) {
      _rxBuffer.shift();
      continue;
    }
    const len = _rxBuffer[1];
    const totalLen = len + 3; // 0x16 + LEN + (LEN bytes including CMD) + CSUM
    if (len < 1 || len > 64) {
      _rxBuffer.shift();
      continue;
    }
    if (_rxBuffer.length < totalLen) {
      break; // 等待后续分包
    }
    const frame = new Uint8Array(_rxBuffer.splice(0, totalLen));
    store()._handleFrame(frame);
  }
}

async function _writeRaw(bytes: Uint8Array, note: string, get: () => OralSerialState, set: (fn: (s: OralSerialState) => Partial<OralSerialState>) => void) {
  const st = get();
  if (!st.connected) return;
  if (st.mode === "bridge" && _ws && _ws.readyState === WebSocket.OPEN) {
    _ws.send(JSON.stringify({ type: "tx", hex: bytesToHex(bytes) }));
    set((s) => ({ txBytes: s.txBytes + bytes.length }));
    get()._appendLog({ dir: "TX", hex: bytesToHex(bytes), note });
    return;
  }
  if (_writer) {
    try {
      await _writer.write(bytes);
      set((s) => ({ txBytes: s.txBytes + bytes.length }));
      get()._appendLog({ dir: "TX", hex: bytesToHex(bytes), note });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      get()._appendLog({ dir: "SYS", hex: "", note: `发送失败: ${msg}` });
      set(() => ({ error: `发送失败: ${msg}` }));
    }
  }
}

function _stopPollTimer() {
  if (_pollTimer !== null) {
    window.clearInterval(_pollTimer);
    _pollTimer = null;
  }
}

export const useOralSerialStore = create<OralSerialState>((set, get) => ({
  mode: "webserial",
  baudRate: _loadNum(BAUD_KEY, 9600),
  intervalMs: _loadNum(INTERVAL_KEY, 1000),
  bridgeUrl: "ws://127.0.0.1:18765",
  connected: false,
  connecting: false,
  polling: false,
  recording: false,
  portLabel: "",
  swVersion: "",
  error: null,
  lastSample: null,
  samples: [],
  recordedSamples: [],
  logs: [],
  rxBytes: 0,
  txBytes: 0,
  badChecksumCount: 0,

  setMode: (mode) => set({ mode, error: null }),
  setBaudRate: (baudRate) => {
    _savePref(BAUD_KEY, String(baudRate));
    set({ baudRate });
  },
  setIntervalMs: (intervalMs) => {
    _savePref(INTERVAL_KEY, String(intervalMs));
    set({ intervalMs });
    if (get().polling) {
      get().stopPolling();
      get().startPolling();
    }
  },
  setBridgeUrl: (bridgeUrl) => set({ bridgeUrl }),

  _appendLog: (entry) => {
    const ts = Date.now();
    const item: SerialLogEntry = { ...entry, ts, timeStr: nowTimeStr(ts) };
    set((s) => ({ logs: [item, ...s.logs].slice(0, MAX_LOGS) }));
  },

  _handleFrame: (frame) => {
    const expected = checksum256Complement(frame.slice(0, frame.length - 1));
    const ok = frame[frame.length - 1] === expected;
    const cmd = frame[2];
    const hex = bytesToHex(frame);

    if (!ok) {
      set((s) => ({ badChecksumCount: s.badChecksumCount + 1 }));
      get()._appendLog({
        dir: "RX",
        hex,
        checksumOk: false,
        note: `校验失败 (期望 ${expected.toString(16).toUpperCase().padStart(2, "0")})`,
      });
      return;
    }

    if (cmd === 0x01 && frame.length >= 16) {
      const df12 = (frame[3] << 8) | frame[4];
      const df34 = (frame[5] << 8) | frame[6];
      const tempRaw = (frame[7] << 8) | frame[8];
      const rhRaw = (frame[9] << 8) | frame[10];
      const ts = Date.now();
      const sample: OralSample = {
        ts,
        timeStr: nowTimeStr(ts),
        df12,
        df34,
        tempC: Math.round(tempRaw) / 10,
        rhPct: Math.round(rhRaw) / 10,
        checksumOk: true,
        rawHex: hex,
      };
      set((s) => {
        const nextSamples =
          s.samples.length >= MAX_SAMPLES ? [...s.samples.slice(1), sample] : [...s.samples, sample];
        const nextRecorded = s.recording ? [...s.recordedSamples, sample] : s.recordedSamples;
        return { lastSample: sample, samples: nextSamples, recordedSamples: nextRecorded };
      });
      get()._appendLog({
        dir: "RX",
        hex,
        checksumOk: true,
        note: `DF1=${df12} · DF3=${df34} · ${sample.tempC.toFixed(1)}°C · ${sample.rhPct.toFixed(1)}%RH`,
      });
      return;
    }

    if (cmd === 0x1e && frame.length >= 5) {
      const ascii = Array.from(frame.slice(3, frame.length - 1))
        .filter((b) => b >= 32 && b <= 126)
        .map((b) => String.fromCharCode(b))
        .join("")
        .trim();
      set({ swVersion: ascii || "unknown" });
      get()._appendLog({ dir: "RX", hex, checksumOk: true, note: `固件版本: ${ascii}` });
      return;
    }

    get()._appendLog({ dir: "RX", hex, checksumOk: true, note: `CMD 0x${cmd.toString(16).toUpperCase()}` });
  },

  connect: async () => {
    const st = get();
    if (st.connected || st.connecting) return;
    set({ connecting: true, error: null });

    if (st.mode === "bridge") {
      try {
        const ws = new WebSocket(st.bridgeUrl);
        _ws = ws;
        ws.onopen = () => {
          set({ connected: true, connecting: false, portLabel: `桥接 (${st.bridgeUrl})` });
          get()._appendLog({ dir: "SYS", hex: "", note: `已连接本地桥接 ${st.bridgeUrl}` });
          // 连接成功后自动查询固件版本并开启后台轮询
          void get().queryVersion();
          get().startPolling();
        };
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data));
            if (msg.type === "sample" && msg.sample) {
              const raw = msg.sample as OralSample;
              const sample: OralSample = {
                ...raw,
                ts: raw.ts || Date.now(),
                timeStr: raw.timeStr || nowTimeStr(raw.ts || Date.now()),
              };
              set((s) => ({
                rxBytes: s.rxBytes + (msg.rx_bytes || 16),
                lastSample: sample,
                samples:
                  s.samples.length >= MAX_SAMPLES ? [...s.samples.slice(1), sample] : [...s.samples, sample],
                recordedSamples: s.recording ? [...s.recordedSamples, sample] : s.recordedSamples,
              }));
              get()._appendLog({
                dir: "RX",
                hex: sample.rawHex,
                checksumOk: sample.checksumOk,
                note: `DF1=${sample.df12} · DF3=${sample.df34} · ${sample.tempC.toFixed(1)}°C · ${sample.rhPct.toFixed(1)}%RH`,
              });
            } else if (msg.type === "rx" && typeof msg.hex === "string") {
              const bytes = msg.hex
                .trim()
                .split(/\s+/)
                .filter(Boolean)
                .map((h: string) => parseInt(h, 16));
              set((s) => ({ rxBytes: s.rxBytes + bytes.length }));
              _rxBuffer.push(...bytes);
              _parseAndExtractFrames(get);
            } else if (msg.type === "info" && msg.sw_version) {
              set({ swVersion: String(msg.sw_version) });
            }
          } catch {
            // ignore malformed ws message
          }
        };
        ws.onerror = () => {
          set({ error: `无法连接本地串口桥 ${st.bridgeUrl}，请确认本地脚本已启动`, connecting: false });
        };
        ws.onclose = () => {
          _stopPollTimer();
          _ws = null;
          set({ connected: false, connecting: false, polling: false });
          get()._appendLog({ dir: "SYS", hex: "", note: "本地桥接已断开" });
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        set({ error: msg, connecting: false });
      }
      return;
    }

    // 浏览器原生 Web Serial API
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nav = navigator as any;
    if (!nav.serial) {
      set({
        connecting: false,
        error: window.isSecureContext
          ? "当前浏览器不支持 Web Serial API，请使用 Chrome 或 Edge 桌面版，或切换为「本地桥接」模式。"
          : "当前为非 HTTPS 地址，Chrome 默认禁用 Web Serial API。请在 chrome://flags/#unsafely-treat-insecure-origin-as-secure 中添加当前地址并重启浏览器，或改用「本地桥接」模式。",
      });
      return;
    }

    try {
      const port = await nav.serial.requestPort();
      await port.open({ baudRate: st.baudRate, dataBits: 8, stopBits: 1, parity: "none" });
      _port = port;
      _rxBuffer = [];
      const info = port.getInfo?.() ?? {};
      const vid = info.usbVendorId ? `VID:${info.usbVendorId.toString(16).toUpperCase().padStart(4, "0")}` : "";
      const pid = info.usbProductId ? `PID:${info.usbProductId.toString(16).toUpperCase().padStart(4, "0")}` : "";
      const label = [vid, pid].filter(Boolean).join(" ") || `WebSerial @ ${st.baudRate}`;

      _writer = port.writable?.getWriter() ?? null;
      _reader = port.readable?.getReader() ?? null;
      _readLoopActive = true;

      set({ connected: true, connecting: false, portLabel: label, error: null });
      _savePref(AUTO_KEY, "1");
      get()._appendLog({ dir: "SYS", hex: "", note: `已连接串口 ${label} (${st.baudRate} 8N1)` });

      // 持续后台读取循环（组件卸载不受影响）
      (async () => {
        try {
          while (_readLoopActive && _reader) {
            const { value, done } = await _reader.read();
            if (done) break;
            if (value && value.length > 0) {
              set((s) => ({ rxBytes: s.rxBytes + value.length }));
              for (let i = 0; i < value.length; i++) _rxBuffer.push(value[i]);
              _parseAndExtractFrames(get);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (_readLoopActive) {
            get()._appendLog({ dir: "SYS", hex: "", note: `读取中断: ${msg}` });
            set({ error: `串口断开: ${msg}` });
          }
        } finally {
          if (_readLoopActive) {
            void get().disconnect();
          }
        }
      })();

      // 连上后立即查固件版本并开始轮询
      await get().queryVersion();
      window.setTimeout(() => {
        if (get().connected && !get().polling) get().startPolling();
      }, 180);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const cancelled = msg.toLowerCase().includes("no port selected") || msg.toLowerCase().includes("aborted");
      set({ connecting: false, error: cancelled ? null : `打开串口失败: ${msg}` });
    }
  },

  tryAutoReconnect: async () => {
    const st = get();
    if (st.connected || st.connecting || st.mode !== "webserial") return;
    try {
      if (localStorage.getItem(AUTO_KEY) !== "1") return;
    } catch {
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nav = navigator as any;
    if (!nav.serial?.getPorts) return;
    try {
      const ports = await nav.serial.getPorts();
      if (!ports || ports.length === 0) return;
      const port = ports[0];
      set({ connecting: true, error: null });
      await port.open({ baudRate: st.baudRate, dataBits: 8, stopBits: 1, parity: "none" });
      _port = port;
      _rxBuffer = [];
      const info = port.getInfo?.() ?? {};
      const vid = info.usbVendorId ? `VID:${info.usbVendorId.toString(16).toUpperCase().padStart(4, "0")}` : "";
      const pid = info.usbProductId ? `PID:${info.usbProductId.toString(16).toUpperCase().padStart(4, "0")}` : "";
      const label = [vid, pid].filter(Boolean).join(" ") || `WebSerial @ ${st.baudRate}`;
      _writer = port.writable?.getWriter() ?? null;
      _reader = port.readable?.getReader() ?? null;
      _readLoopActive = true;
      set({ connected: true, connecting: false, portLabel: label, error: null });
      get()._appendLog({ dir: "SYS", hex: "", note: `刷新后已自动重连 ${label} (${st.baudRate} 8N1)` });
      (async () => {
        try {
          while (_readLoopActive && _reader) {
            const { value, done } = await _reader.read();
            if (done) break;
            if (value && value.length > 0) {
              set((s) => ({ rxBytes: s.rxBytes + value.length }));
              for (let i = 0; i < value.length; i++) _rxBuffer.push(value[i]);
              _parseAndExtractFrames(get);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (_readLoopActive) {
            get()._appendLog({ dir: "SYS", hex: "", note: `读取中断: ${msg}` });
            set({ error: `串口断开: ${msg}` });
          }
        } finally {
          if (_readLoopActive) {
            void get().disconnect(false);
          }
        }
      })();
      await get().queryVersion();
      window.setTimeout(() => {
        if (get().connected && !get().polling) get().startPolling();
      }, 180);
    } catch {
      set({ connecting: false });
    }
  },

  disconnect: async (manual = true) => {
    if (manual) _savePref(AUTO_KEY, null);
    _stopPollTimer();
    _readLoopActive = false;
    set({ polling: false });

    if (_ws) {
      try {
        _ws.close();
      } catch {
        // ignore
      }
      _ws = null;
    }

    try {
      if (_reader) {
        await _reader.cancel();
        _reader.releaseLock();
      }
    } catch {
      // ignore
    }
    _reader = null;

    try {
      if (_writer) {
        _writer.releaseLock();
      }
    } catch {
      // ignore
    }
    _writer = null;

    try {
      if (_port) {
        await _port.close();
      }
    } catch {
      // ignore
    }
    _port = null;
    _rxBuffer = [];

    if (get().connected) {
      set({ connected: false, portLabel: "" });
      get()._appendLog({ dir: "SYS", hex: "", note: "串口已断开" });
    }
  },

  readOnce: async () => {
    await _writeRaw(CMD_READ, "读取传感器数据", get, set);
  },

  queryVersion: async () => {
    await _writeRaw(CMD_SW_VER, "查询固件版本", get, set);
  },

  queryInfo: async () => {
    await _writeRaw(CMD_INFO, "查询模块信息", get, set);
  },

  startPolling: () => {
    if (!get().connected) return;
    _stopPollTimer();
    set({ polling: true });
    void get().readOnce();
    _pollTimer = window.setInterval(() => {
      if (!get().connected) {
        _stopPollTimer();
        set({ polling: false });
        return;
      }
      void get().readOnce();
    }, Math.max(250, get().intervalMs));
  },

  stopPolling: () => {
    _stopPollTimer();
    set({ polling: false });
  },

  startRecording: () => {
    set({ recording: true, recordedSamples: [] });
    get()._appendLog({ dir: "SYS", hex: "", note: "开始录制 CSV 样本" });
  },

  stopRecording: () => {
    const cnt = get().recordedSamples.length;
    set({ recording: false });
    get()._appendLog({ dir: "SYS", hex: "", note: `停止录制，共 ${cnt} 条样本` });
  },

  clearData: () => {
    set({ samples: [], lastSample: null, badChecksumCount: 0 });
  },

  clearLogs: () => {
    set({ logs: [] });
  },

  exportCsv: () => {
    const st = get();
    const rows = st.recordedSamples.length > 0 ? st.recordedSamples : st.samples;
    if (!rows.length) return;
    const header = "timestamp_ms,time,df12_main,df34_aux,temp_c,rh_pct,checksum_ok,raw_hex";
    const lines = rows.map(
      (r) => `${r.ts},${r.timeStr},${r.df12},${r.df34},${r.tempC.toFixed(1)},${r.rhPct.toFixed(1)},${r.checksumOk ? 1 : 0},"${r.rawHex}"`
    );
    const csv = "\uFEFF" + [header, ...lines].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const tsTag = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    a.href = url;
    a.download = `oral_h2s_${tsTag}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  },
}));
