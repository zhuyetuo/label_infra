import { useEffect, useMemo, useRef } from "react";
import {
  Alert,
  Badge,
  Button,
  Card,
  Col,
  Collapse,
  Input,
  Row,
  Segmented,
  Select,
  Space,
  Statistic,
  Tag,
  Typography,
} from "antd";
import {
  ClearOutlined,
  DownloadOutlined,
  DisconnectOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ThunderboltOutlined,
  UsbOutlined,
} from "@ant-design/icons";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { useOralSerialStore, type OralSample } from "@/stores/oralSerialStore";

const BAUD_OPTIONS = [9600, 19200, 38400, 57600, 115200].map((v) => ({ value: v, label: `${v}` }));
const INTERVAL_OPTIONS = [
  { value: 500, label: "0.5s" },
  { value: 1000, label: "1s" },
  { value: 2000, label: "2s" },
  { value: 5000, label: "5s" },
];

function SingleSeriesChart({
  title,
  unit,
  color,
  dash,
  samples,
  getValue,
  height = 200,
}: {
  title: string;
  unit: string;
  color: string;
  dash?: number[];
  samples: OralSample[];
  getValue: (s: OralSample) => number;
  height?: number;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);

  useEffect(() => {
    if (!wrapRef.current) return;
    const width = wrapRef.current.clientWidth || 480;
    const opts: uPlot.Options = {
      width,
      height,
      scales: {
        x: { time: true },
        y: { auto: true },
      },
      axes: [
        { stroke: "#8c8c8c", grid: { stroke: "rgba(140,140,140,0.15)" } },
        {
          scale: "y",
          label: unit,
          stroke: color,
          grid: { stroke: "rgba(140,140,140,0.15)" },
          size: 56,
        },
      ],
      series: [
        {},
        { label: title, scale: "y", stroke: color, width: 2, ...(dash ? { dash } : {}) },
      ],
      legend: { show: false },
    };

    const u = new uPlot(opts, [[], []], wrapRef.current);
    plotRef.current = u;

    const ro = new ResizeObserver(() => {
      if (wrapRef.current && plotRef.current) {
        plotRef.current.setSize({ width: wrapRef.current.clientWidth || 480, height });
      }
    });
    ro.observe(wrapRef.current);

    return () => {
      ro.disconnect();
      u.destroy();
      plotRef.current = null;
    };
  }, [color, height, title, unit, dash]);

  useEffect(() => {
    const u = plotRef.current;
    if (!u) return;
    if (!samples.length) {
      u.setData([[], []]);
      return;
    }
    u.setData([samples.map((s) => s.ts / 1000), samples.map(getValue)]);
  }, [samples, getValue]);

  return <div ref={wrapRef} style={{ width: "100%", minHeight: height }} />;
}

export default function OralSerialTab() {
  const {
    mode,
    baudRate,
    intervalMs,
    bridgeUrl,
    connected,
    connecting,
    polling,
    recording,
    portLabel,
    swVersion,
    error,
    lastSample,
    samples,
    recordedSamples,
    logs,
    rxBytes,
    txBytes,
    badChecksumCount,
    setMode,
    setBaudRate,
    setIntervalMs,
    setBridgeUrl,
    connect,
    disconnect,
    startPolling,
    stopPolling,
    readOnce,
    queryVersion,
    startRecording,
    stopRecording,
    clearData,
    clearLogs,
    exportCsv,
  } = useOralSerialStore();

  const stats = useMemo(() => {
    if (!samples.length) return { df12Max: 0, df12Avg: 0, df34Max: 0, tempAvg: 0, rhAvg: 0 };
    const df12Max = Math.max(...samples.map((s) => s.df12));
    const df34Max = Math.max(...samples.map((s) => s.df34));
    const df12Avg = samples.reduce((a, b) => a + b.df12, 0) / samples.length;
    const tempAvg = samples.reduce((a, b) => a + b.tempC, 0) / samples.length;
    const rhAvg = samples.reduce((a, b) => a + b.rhPct, 0) / samples.length;
    return { df12Max, df12Avg, df34Max, tempAvg, rhAvg };
  }, [samples]);

  const isInsecure = typeof window !== "undefined" && !window.isSecureContext;
  const exportCount = recordedSamples.length > 0 ? recordedSamples.length : samples.length;

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <Card size="small">
        <Space wrap size={[12, 8]} style={{ width: "100%", justifyContent: "space-between" }}>
          <Space wrap size={8}>
            <Badge
              status={connected ? (polling ? "processing" : "success") : "default"}
              text={
                <Typography.Text strong>
                  {connected ? `已连接：${portLabel}` : "未连接串口"}
                </Typography.Text>
              }
            />
            {connected && (
              <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                后台常驻：切换 Tab 或页面不断连
              </Tag>
            )}
            {swVersion && (
              <Tag color={swVersion.toUpperCase().includes("HCHO") ? "warning" : "cyan"}>
                固件: {swVersion}
              </Tag>
            )}
            {recording && (
              <Tag color="red">录制中：{recordedSamples.length} 条</Tag>
            )}
          </Space>

          <Space wrap size={8}>
            <Segmented
              size="small"
              value={mode}
              disabled={connected}
              onChange={(v) => setMode(v as "webserial" | "bridge")}
              options={[
                { label: "浏览器直连 (Web Serial)", value: "webserial" },
                { label: "本地桥接 (WebSocket)", value: "bridge" },
              ]}
            />
            {mode === "bridge" ? (
              <Input
                size="small"
                value={bridgeUrl}
                disabled={connected}
                onChange={(e) => setBridgeUrl(e.target.value)}
                style={{ width: 200 }}
                placeholder="ws://127.0.0.1:18765"
              />
            ) : (
              <Select
                size="small"
                value={baudRate}
                disabled={connected}
                options={BAUD_OPTIONS}
                onChange={setBaudRate}
                style={{ width: 92 }}
              />
            )}
            <Select
              size="small"
              value={intervalMs}
              options={INTERVAL_OPTIONS}
              onChange={setIntervalMs}
              style={{ width: 76 }}
            />
            {!connected ? (
              <Button
                type="primary"
                size="small"
                icon={<UsbOutlined />}
                loading={connecting}
                onClick={() => void connect()}
              >
                连接串口
              </Button>
            ) : (
              <Button
                danger
                size="small"
                icon={<DisconnectOutlined />}
                onClick={() => void disconnect()}
              >
                断开
              </Button>
            )}
          </Space>
        </Space>

        <Space wrap size={8} style={{ marginTop: 10 }}>
          {polling ? (
            <Button size="small" icon={<PauseCircleOutlined />} onClick={stopPolling}>
              暂停轮询
            </Button>
          ) : (
            <Button
              size="small"
              type="primary"
              ghost
              icon={<PlayCircleOutlined />}
              disabled={!connected}
              onClick={startPolling}
            >
              开始轮询
            </Button>
          )}
          <Button size="small" icon={<ThunderboltOutlined />} disabled={!connected} onClick={() => void readOnce()}>
            单次读取
          </Button>
          <Button size="small" disabled={!connected} onClick={() => void queryVersion()}>
            读固件版本
          </Button>
          {!recording ? (
            <Button size="small" disabled={!connected} onClick={startRecording}>
              开始录制 CSV
            </Button>
          ) : (
            <Button size="small" danger onClick={stopRecording}>
              停止录制 ({recordedSamples.length})
            </Button>
          )}
          <Button size="small" icon={<DownloadOutlined />} disabled={exportCount === 0} onClick={exportCsv}>
            导出 CSV ({exportCount})
          </Button>
          <Button size="small" icon={<ClearOutlined />} onClick={clearData}>
            清空曲线
          </Button>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            TX: {txBytes}B ｜ RX: {rxBytes}B ｜ 校验失败: {badChecksumCount} ｜ 缓冲: {samples.length} 点
          </Typography.Text>
        </Space>

        {isInsecure && mode === "webserial" && (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 10 }}
            message="当前为 HTTP 非安全上下文，Chrome 默认禁用 Web Serial API"
            description={
              <span style={{ fontSize: 12 }}>
                解决方式：① Chrome 打开{" "}
                <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>，填入{" "}
                <code>{window.location.origin}</code> 并设 Enabled 后重启浏览器；② 或切换上方为「本地桥接 (WebSocket)」模式。
              </span>
            }
          />
        )}
        {swVersion && swVersion.toUpperCase().includes("HCHO") && (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 10 }}
            message={`检测到固件版本为 ${swVersion}（字面为甲醛 HCHO 固件）`}
            description="请核对传感器模组丝印与规格书：确认是否为 H2S 模组共用固件，以及 DF1–DF4 实际单位与量程。"
          />
        )}
        {error && (
          <Alert type="error" showIcon style={{ marginTop: 10 }} message={error} />
        )}
      </Card>

      <Row gutter={[12, 12]}>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="DF1–DF2 主气体浓度"
              value={lastSample?.df12 ?? "--"}
              valueStyle={{ color: "#1677ff" }}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              峰值 {stats.df12Max} ｜ 均值 {stats.df12Avg.toFixed(1)}
            </Typography.Text>
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="DF3–DF4 备用字段"
              value={lastSample?.df34 ?? "--"}
              valueStyle={{ color: "#722ed1" }}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              峰值 {stats.df34Max}
            </Typography.Text>
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="DF5–DF6 温度"
              value={lastSample ? lastSample.tempC.toFixed(1) : "--"}
              suffix={lastSample ? "°C" : ""}
              valueStyle={{ color: "#fa8c16" }}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              均值 {samples.length ? `${stats.tempAvg.toFixed(1)} °C` : "--"}
            </Typography.Text>
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="DF7–DF8 湿度"
              value={lastSample ? lastSample.rhPct.toFixed(1) : "--"}
              suffix={lastSample ? "%RH" : ""}
              valueStyle={{ color: "#13c2c2" }}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              均值 {samples.length ? `${stats.rhAvg.toFixed(1)} %RH` : "--"}
            </Typography.Text>
          </Card>
        </Col>
      </Row>

      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          <Card
            size="small"
            title="DF1–DF2 主气体浓度 · 实时曲线"
            extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>当前 {lastSample?.df12 ?? "--"} ｜ 峰值 {stats.df12Max}</Typography.Text>}
          >
            <SingleSeriesChart
              title="DF1–DF2"
              unit="raw"
              color="#1677ff"
              samples={samples}
              getValue={(s) => s.df12}
            />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card
            size="small"
            title="DF3–DF4 备用字段 · 实时曲线"
            extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>当前 {lastSample?.df34 ?? "--"} ｜ 峰值 {stats.df34Max}</Typography.Text>}
          >
            <SingleSeriesChart
              title="DF3–DF4"
              unit="raw"
              color="#722ed1"
              samples={samples}
              getValue={(s) => s.df34}
            />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card
            size="small"
            title="DF5–DF6 温度 · 实时曲线"
            extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>当前 {lastSample ? `${lastSample.tempC.toFixed(1)} °C` : "--"} ｜ 均值 {samples.length ? `${stats.tempAvg.toFixed(1)} °C` : "--"}</Typography.Text>}
          >
            <SingleSeriesChart
              title="温度"
              unit="°C"
              color="#fa8c16"
              samples={samples}
              getValue={(s) => s.tempC}
            />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card
            size="small"
            title="DF7–DF8 湿度 · 实时曲线"
            extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>当前 {lastSample ? `${lastSample.rhPct.toFixed(1)} %RH` : "--"} ｜ 均值 {samples.length ? `${stats.rhAvg.toFixed(1)} %RH` : "--"}</Typography.Text>}
          >
            <SingleSeriesChart
              title="湿度"
              unit="%RH"
              color="#13c2c2"
              samples={samples}
              getValue={(s) => s.rhPct}
            />
          </Card>
        </Col>
      </Row>

      <Collapse
        size="small"
        items={[
          {
            key: "hex-log",
            label: (
              <Space size={8}>
                <span>串口收发 HEX 日志</span>
                <Tag style={{ marginInlineEnd: 0 }}>{logs.length} / 300 条</Tag>
                {badChecksumCount > 0 && <Tag color="red">校验失败 {badChecksumCount}</Tag>}
              </Space>
            ),
            extra: (
              <Space size={8} onClick={(e) => e.stopPropagation()}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  读取帧: <code>11 01 01 ED</code> ｜ 固件帧: <code>11 01 1E D0</code>
                </Typography.Text>
                <Button size="small" onClick={clearLogs}>
                  清空日志
                </Button>
              </Space>
            ),
            children: (
              <div
                style={{
                  maxHeight: 240,
                  overflowY: "auto",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: 12,
                  lineHeight: 1.7,
                }}
              >
                {logs.length === 0 ? (
                  <Typography.Text type="secondary">暂无收发记录。连接串口后会自动查询固件版本并开始 1s 轮询。</Typography.Text>
                ) : (
                  logs.map((l, idx) => (
                    <div key={`${l.ts}-${idx}`} style={{ display: "flex", gap: 8, borderBottom: "1px solid rgba(140,140,140,0.12)" }}>
                      <span style={{ color: "#8c8c8c", flexShrink: 0 }}>{l.timeStr}</span>
                      <Tag
                        color={l.dir === "TX" ? "blue" : l.dir === "RX" ? (l.checksumOk === false ? "red" : "green") : "default"}
                        style={{ marginInlineEnd: 0, lineHeight: "18px", height: 20 }}
                      >
                        {l.dir}
                      </Tag>
                      {l.hex && <span style={{ flexShrink: 0 }}>{l.hex}</span>}
                      {l.note && <span style={{ color: "#8c8c8c" }}>{l.note}</span>}
                    </div>
                  ))
                )}
              </div>
            ),
          },
        ]}
      />
    </Space>
  );
}
