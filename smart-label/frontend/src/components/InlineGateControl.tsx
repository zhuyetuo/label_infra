import { useState } from "react";
import { Button, Popover, Segmented, Slider, Space, Switch, Tag, Tooltip, Typography } from "antd";
import { ControlOutlined, SaveOutlined } from "@ant-design/icons";

const { Text } = Typography;

export type GatePresetKey = "off" | "loose" | "standard" | "strict" | "live" | "custom";

export interface InlineGateCfg {
  enabled: boolean;
  min_acc_rms: number;
  min_gyro_rms: number;
  walk_band_hi: number;
  max_walk_acc: number;
  min_sc_gyro: number;
  min_dom_gyro_hz: number;
  spec_logic: "or" | "and";
  trim_split: boolean;
  max_dur_s: number;
}

export interface SegPhysMetrics {
  dur_s: number;
  acc_rms: number;
  gyro_rms: number;
  dom_f_gyro: number;
  r_wk_26: number;
  r_wk_32: number;
  r_sc_g_35: number;
}

export const GATE_PRESETS: Record<Exclude<GatePresetKey, "live" | "custom">, InlineGateCfg> = {
  off: {
    enabled: false,
    min_acc_rms: 0.08,
    min_gyro_rms: 18,
    walk_band_hi: 3.2,
    max_walk_acc: 0.12,
    min_sc_gyro: 0.25,
    min_dom_gyro_hz: 3.0,
    spec_logic: "or",
    trim_split: true,
    max_dur_s: 120,
  },
  loose: {
    enabled: true,
    min_acc_rms: 0.08,
    min_gyro_rms: 18,
    walk_band_hi: 2.6,
    max_walk_acc: 0.25,
    min_sc_gyro: 0.15,
    min_dom_gyro_hz: 2.2,
    spec_logic: "and",
    trim_split: true,
    max_dur_s: 120,
  },
  standard: {
    enabled: true,
    min_acc_rms: 0.08,
    min_gyro_rms: 18,
    walk_band_hi: 3.2,
    max_walk_acc: 0.2,
    min_sc_gyro: 0.2,
    min_dom_gyro_hz: 2.5,
    spec_logic: "and",
    trim_split: true,
    max_dur_s: 120,
  },
  strict: {
    enabled: true,
    min_acc_rms: 0.08,
    min_gyro_rms: 18,
    walk_band_hi: 3.2,
    max_walk_acc: 0.12,
    min_sc_gyro: 0.25,
    min_dom_gyro_hz: 3.0,
    spec_logic: "or",
    trim_split: true,
    max_dur_s: 120,
  },
};

export function evalInlineGate(
  m: SegPhysMetrics | undefined,
  g: InlineGateCfg
): { pass: boolean; reasons: string[] } {
  if (!g.enabled || !m) return { pass: true, reasons: [] };
  const reasons: string[] = [];
  const lowAcc = m.acc_rms < g.min_acc_rms;
  const lowGyr = m.gyro_rms < g.min_gyro_rms;
  const tooLong = g.max_dur_s > 0 && g.max_dur_s < 300 && m.dur_s > g.max_dur_s;
  if (lowAcc) reasons.push(`Acc${m.acc_rms.toFixed(2)}g`);
  if (lowGyr) reasons.push(`Gyr${Math.round(m.gyro_rms)}`);
  if (tooLong) reasons.push(`${Math.round(m.dur_s)}s>${g.max_dur_s}s`);

  const rWk = g.walk_band_hi <= 2.7 ? m.r_wk_26 : m.r_wk_32;
  const walkHi = rWk >= g.max_walk_acc;
  const scLow = m.r_sc_g_35 < g.min_sc_gyro;
  const domLow = m.dom_f_gyro < g.min_dom_gyro_hz;
  const badSpec = g.spec_logic === "and" ? walkHi && (scLow || domLow) : walkHi || scLow || domLow;
  if (badSpec) {
    if (walkHi) reasons.push(`步频${Math.round(rWk * 100)}%`);
    if (scLow) reasons.push(`抓挠带${Math.round(m.r_sc_g_35 * 100)}%`);
    if (domLow) reasons.push(`主频${m.dom_f_gyro.toFixed(1)}Hz`);
  }
  return { pass: !(lowAcc || lowGyr || tooLong || badSpec), reasons };
}

const PRESET_LABEL: Record<GatePresetKey, string> = {
  off: "关",
  loose: "宽松",
  standard: "标准",
  strict: "严格",
  live: "线上",
  custom: "自定义",
};

export default function InlineGateControl({
  preset,
  onSelectPreset,
  cfg,
  onPatchCfg,
  hideBlocked,
  onHideBlockedChange,
  sizeGroup,
  totalScratch,
  blockedCount,
  loading,
  onOpenLoad,
  onSaveLive,
  saving,
}: {
  preset: GatePresetKey;
  onSelectPreset: (k: GatePresetKey) => void;
  cfg: InlineGateCfg;
  onPatchCfg: (patch: Partial<InlineGateCfg>) => void;
  hideBlocked: boolean;
  onHideBlockedChange: (v: boolean) => void;
  sizeGroup: "small" | "medlarge";
  totalScratch: number;
  blockedCount: number;
  loading: boolean;
  onOpenLoad: () => void;
  onSaveLive: () => void;
  saving: boolean;
}) {
  const [showSliders, setShowSliders] = useState(false);

  const content = (
    <div style={{ width: 320 }}>
      <Space direction="vertical" size={10} style={{ width: "100%" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <Space size={6}>
            <Text strong style={{ fontSize: 13 }}>6 轴物理门控即时预览</Text>
            <Tag color={sizeGroup === "small" ? "purple" : "blue"} style={{ margin: 0, fontSize: 11 }}>
              {sizeGroup === "small" ? "小型犬" : "中大型犬"}
            </Tag>
          </Space>
          {cfg.enabled && totalScratch > 0 && (
            <Text style={{ fontSize: 12, color: blockedCount > 0 ? "#f87171" : "#4ade80" }}>
              拦 {blockedCount} / 留 {totalScratch - blockedCount}
            </Text>
          )}
        </div>

        <Segmented
          block
          size="small"
          value={preset === "custom" ? "strict" : preset}
          options={[
            { label: "关", value: "off" },
            { label: "宽松", value: "loose" },
            { label: "标准", value: "standard" },
            { label: "严格", value: "strict" },
            { label: "线上", value: "live" },
          ]}
          onChange={(v) => onSelectPreset(v as GatePresetKey)}
        />

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12 }}>
          <span>直接隐藏被拦片段（关=标红展示原因）</span>
          <Switch size="small" checked={hideBlocked} disabled={!cfg.enabled} onChange={onHideBlockedChange} />
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <Button
            size="small"
            type="link"
            style={{ padding: 0, fontSize: 12 }}
            onClick={() => setShowSliders((s) => !s)}
          >
            {showSliders ? "收起微调滑块 ▲" : "展开微调滑块 ▼"}
          </Button>
          <Tooltip title={`保存当前参数为线上「${sizeGroup === "small" ? "小型犬" : "中大型犬"}」默认门控`}>
            <Button
              size="small"
              type="primary"
              icon={<SaveOutlined />}
              loading={saving}
              onClick={onSaveLive}
            >
              设为线上默认
            </Button>
          </Tooltip>
        </div>

        {showSliders && (
          <div style={{ borderTop: "1px solid rgba(255,255,255,0.08)", paddingTop: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
              <span>步频占比上限 (防走/跑/跳)</span>
              <Text strong>{Math.round(cfg.max_walk_acc * 100)}%</Text>
            </div>
            <Slider
              min={0.05}
              max={0.5}
              step={0.01}
              value={cfg.max_walk_acc}
              onChange={(v) => onPatchCfg({ max_walk_acc: v, enabled: true })}
              style={{ margin: "2px 0 6px" }}
            />
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
              <span>陀螺抓挠带(3.5-7.5Hz)下限</span>
              <Text strong>{Math.round(cfg.min_sc_gyro * 100)}%</Text>
            </div>
            <Slider
              min={0}
              max={0.5}
              step={0.01}
              value={cfg.min_sc_gyro}
              onChange={(v) => onPatchCfg({ min_sc_gyro: v, enabled: true })}
              style={{ margin: "2px 0 6px" }}
            />
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
              <span>陀螺仪主频下限</span>
              <Text strong>{cfg.min_dom_gyro_hz.toFixed(1)} Hz</Text>
            </div>
            <Slider
              min={1.5}
              max={4.0}
              step={0.1}
              value={cfg.min_dom_gyro_hz}
              onChange={(v) => onPatchCfg({ min_dom_gyro_hz: v, enabled: true })}
              style={{ margin: "2px 0 6px" }}
            />
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
              <span>单段最长时长上限</span>
              <Text strong>{cfg.max_dur_s >= 300 ? "不限" : `${cfg.max_dur_s}s`}</Text>
            </div>
            <Slider
              min={30}
              max={300}
              step={10}
              value={cfg.max_dur_s}
              onChange={(v) => onPatchCfg({ max_dur_s: v, enabled: true })}
              style={{ margin: "2px 0 6px" }}
            />
            <Space size={6} style={{ marginTop: 4 }}>
              <Segmented
                size="small"
                value={cfg.walk_band_hi <= 2.7 ? 2.6 : 3.2}
                options={[
                  { label: "1-2.6Hz", value: 2.6 },
                  { label: "1-3.2Hz", value: 3.2 },
                ]}
                onChange={(v) => onPatchCfg({ walk_band_hi: Number(v), enabled: true })}
              />
              <Segmented
                size="small"
                value={cfg.spec_logic}
                options={[
                  { label: "宽松 AND", value: "and" },
                  { label: "严格 OR", value: "or" },
                ]}
                onChange={(v) => onPatchCfg({ spec_logic: v as "or" | "and", enabled: true })}
              />
            </Space>
          </div>
        )}
      </Space>
    </div>
  );

  return (
    <Popover
      content={content}
      trigger="click"
      placement="bottomRight"
      onOpenChange={(open) => {
        if (open) onOpenLoad();
      }}
    >
      <Button
        size="small"
        loading={loading}
        icon={<ControlOutlined />}
        type={cfg.enabled ? "primary" : "default"}
        style={
          cfg.enabled
            ? { background: "#7c3aed", borderColor: "#7c3aed" }
            : { borderColor: "rgba(167,139,250,0.45)", color: "#c4b5fd" }
        }
      >
        {cfg.enabled
          ? `门控·${PRESET_LABEL[preset]}${totalScratch > 0 ? ` (拦${blockedCount}/${totalScratch})` : ""}`
          : "物理门控"}
      </Button>
    </Popover>
  );
}
