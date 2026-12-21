import { useState } from "react";
import { Card, Segmented, Space, Table, Tag, Typography } from "antd";

const { Text } = Typography;

interface ArchRow {
  key: string;
  cat: "ml" | "srv_dl" | "edge_dl";
  catLabel: string;
  arch: string;
  rep: string;
  io: "M2O" | "M2M";
  perf: string;
  pros: string;
  cons: string;
  status: "ok" | "mid" | "no";
  verdict: string;
}

const ARCH_ROWS: ArchRow[] = [
  {
    key: "rf", cat: "ml", catLabel: "传统机器学习",
    arch: "Random Forest (随机森林)", rep: "早期 1s 窗基线", io: "M2O",
    perf: "抓挠事件 F1 ~0.44，起止误差 >1.5s",
    pros: "训练快、无需 GPU、特征可解释性强",
    cons: "依赖手工频域/统计特征，跨狗泛化差，树模型体积大难上 MCU",
    status: "no", verdict: "已淘汰（仅作早期基线）",
  },
  {
    key: "xgb", cat: "ml", catLabel: "传统机器学习",
    arch: "XGBoost (梯度提升树)", rep: "#78 (88 KB 端侧树)", io: "M2O",
    perf: "11-27 窗口 F1 89.2% / 事件 F1 62.1%",
    pros: "表格特征强、训练稳定、可导出 C if-else 树",
    cons: "无法直接学习原始波形时序形态；88 KB 体积大，在同测试集上被 4.8 KB CNN 反超",
    status: "no", verdict: "已被轻量 1D-CNN / TCN 反超",
  },
  {
    key: "srv_cnn", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "6 轴 1D-CNN", rep: "#88 / #91 (50Hz 9类)", io: "M2O",
    perf: "抓挠片段 F1 ~0.92，事件级 IoU≥0.5 ~0.58",
    pros: "推理极快、结构简单、训练成本低",
    cons: "感受野偏短，复杂动作（甩头/舔/啃/蹦跳）上下文区分不如注意力模型",
    status: "mid", verdict: "已被 ASFormer 替代",
  },
  {
    key: "bigru", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "ResNet-BiGRU", rep: "#83 (77万参) / #84 (191万参) / #90", io: "M2O",
    perf: "博朗旺高召回，跨影棚泛化偏弱",
    pros: "双向循环捕捉前后文时序依赖，长段召回高",
    cons: "串行 RNN 推理慢，单场地训练容易偏科，不如空洞卷积+注意力稳健",
    status: "no", verdict: "过渡方案，已升级 ASFormer",
  },
  {
    key: "conformer", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "Conformer1D", rep: "#85 (6轴 9类)", io: "M2O",
    perf: "多类均衡，训练耗时偏高",
    pros: "兼顾局部卷积与全局自注意力",
    cons: "小数据集易过拟合，且对动作边界切分不如 MS-TCN++ / ASFormer 专精",
    status: "no", verdict: "对照实验，未作主力",
  },
  {
    key: "mstcnpp", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "MS-TCN++ (多阶段空洞 TCN)", rep: "#107 (50Hz 2s 10类)", io: "M2O",
    perf: "10 类高分辨率，边界响应快",
    pros: "纯多阶段空洞卷积，抗帧间抖动能力强",
    cons: "全局跨段注意力略弱于 ASFormer，含吠叫 10 类受限于无麦克风",
    status: "mid", verdict: "端侧 Tiny-MSTCN 的架构灵感来源",
  },
  {
    key: "asformer", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "ASFormer1D (空洞卷积 + 自注意力) ⭐", rep: "#110 (9类 inv_pose, 9.58M参)", io: "M2O",
    perf: "4套盲测零门控 IoU≥0.3 F1 77.3% / IoU≥0.5 69.9% (+10pp) · 进食 70.2%",
    pros: "长视野自注意力 + SO(3) 倾角通道，兼顾抓挠高精度与吃喝舔啃甩头 9 类识别",
    cons: "体积 ~2MB 需 GPU 推理，4s 大窗中位边界误差 0.65s（需 0.25s 能量精修）",
    status: "ok", verdict: "⭐ 服务端当前主力 & 端侧蒸馏老师",
  },
  {
    key: "ul_cnn", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "极小 1D-CNN ([8,16,24] k=5)", rep: "#79 / #82 (4.8 KB, 101K MACs)", io: "M2O",
    perf: "11-27 二分类窗口 93.9% / 事件 70.3%",
    pros: "极致小巧（4.8 KB 全进 8K Cache），算力极低（~3 ms）",
    cons: "仅做二分类（抓挠 vs 活动），多类行为扩展和复杂场景上限受限于感受野",
    status: "mid", verdict: "早期极简标杆，已升级 Tiny-MSTCN",
  },
  {
    key: "dscnn", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "DS-CNN (MobileNet 深度可分离)", rep: "edge_kd_ds_cnn (~10 KB)", io: "M2O",
    perf: "4套盲测抓挠事件 IoU≥0.3 F1 69.9%",
    pros: "经典移动端轻量卷积，CMSIS-NN 原生加速友好",
    cons: "同体积（~10 KB）下时间多尺度感受野不如空洞 TCN，F1 低 1.7pp",
    status: "no", verdict: "架构 PK 落败于 Tiny-MSTCN",
  },
  {
    key: "cnngru", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "Tiny-CNN + 单向 GRU", rep: "edge_kd_cnn_gru (~10 KB)", io: "M2O",
    perf: "4套盲测抓挠事件 IoU≥0.3 F1 67.4%",
    pros: "单向 GRU 可流式传递隐状态（仅 128B）",
    cons: "端侧部署算子复杂（sigmoid/tanh 查表），且同体积精度垫底（67.4%）",
    status: "no", verdict: "架构 PK 垫底，放弃",
  },
  {
    key: "tiny_mstcn", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "Tiny-MSTCN (轻量因果 2 阶段 TCN) ⭐", rep: "n / s / m / l 全 8-bit 纯 C SDK", io: "M2O",
    perf: "l 档 4套盲测 F1 73.2% / IoU≥0.5 68.0% · 中位 IoU 0.85 · 误差 0.4s",
    pros: "纯 1D 深度可分离空洞卷积，全 8-bit 静态 RAM 仅 6.2 KB；2 阶段残差抗抖动，边界比 6 轴老师还准",
    cons: "纯 3 轴无陀螺仪，单模上限约 73.2%（再涨需更多训练数据）",
    status: "ok", verdict: "⭐ GR5515 量产定型架构（n+l 级联）",
  },
  {
    key: "mstcnpp_m2m_16s", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "MS-TCN++ M2M (16s 长上下文) 🥇", rep: "srv_6ax_50hz_mstcnpp_m2m_16s (585K)", io: "M2M",
    perf: "零泄漏 4套盲测 IoU≥0.3 82.4% / IoU≥0.5 78.0% · FP仅44 · 12-19误报拦8/8",
    pros: "16 秒长视野逐帧输出 + TMSE 边界平滑；#23小狗88.4%、#31深小80.5%，单模误报最少",
    cons: "需 6 轴 50Hz GPU 推理，用于服务端主力 & 蒸馏老师",
    status: "ok", verdict: "🥇 服务端 16s M2M 单模冠军（FP 最少）",
  },
  {
    key: "actionformer_bdy_16s", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "ActionFormer-Bdy (16s + 边界头) 🥈", rep: "srv_6ax_50hz_actionformer_bdy_16s (389K)", io: "M2M",
    perf: "零泄漏 4套盲测 81.8% / 77.5% · 起止误差 0.25s/0.30s · 12-19拦8/8",
    pros: "FPN 多尺度 + Transformer + 显式起止边界回归头，#23小狗 88.9%，边界全场最准",
    cons: "需 GPU 推理，与 MS-TCN++ 融合互补最强",
    status: "ok", verdict: "🥈 起止边界全场最准（0.25s/0.30s）",
  },
  {
    key: "asformer_m2m_16s", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "ASFormer-M2M (16s 编码+精修解码)", rep: "srv_6ax_50hz_asformer_m2m_16s (520K)", io: "M2M",
    perf: "零泄漏 4套盲测 81.7% / 76.8% · 起止0.26s/0.35s · 12-19拦8/8",
    pros: "#24 影棚中大犬单模最高 76.5%，长程自注意力抗走路误报极稳",
    cons: "需 GPU 推理，适合进融合教师",
    status: "ok", verdict: "🥉 中大犬最稳，融合核心成员",
  },
  {
    key: "conformer_m2m_16s", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "Conformer-M2M (16s 卷积+自注意力)", rep: "srv_6ax_50hz_conformer_m2m_16s (340K)", io: "M2M",
    perf: "零泄漏 4套盲测 81.6% / 75.9% · TP=257最高 · #32=88.9% · 12-19拦8/8",
    pros: "参数最精简（340K），真抓挠召回率全场最高（257/303）",
    cons: "单模 FP=70 略高，适合搭配 MS-TCN++ 融合",
    status: "ok", verdict: "⭐ 召回率全场最高，融合主力",
  },
  {
    key: "m2m_ens4", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "4模型 M2M 融合新教师 (MS+AF+AS+Conf) 👑", rep: "srv_6ax_50hz_m2m_ens4_16s", io: "M2M",
    perf: "零泄漏 4套盲测 IoU≥0.3 83.8% / IoU≥0.5 78.0% · TP=257 · #32=91.5% · 12-19拦8/8",
    pros: "零泄漏历史最高！#23小狗88.3%、#31深小80.3%、#32深大91.5%，全面碾压旧 M2O",
    cons: "服务端 GPU 4 模型集成推理，用于金标复核 & 端侧蒸馏教师",
    status: "ok", verdict: "👑 服务端零泄漏历史最高 & 新主力教师",
  },
  {
    key: "edge_50hz_3ax", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "Tiny-MSTCN-s-50Hz (纯3轴高频冲击) ⭐", rep: "edge_3ax_50hz_tiny_mstcn_s (18 KB)", io: "M2O",
    perf: "零泄漏 4套盲测 74.3% / 63.1% · TP=199/FP=34 · #32=89.7% · 0陀螺仪",
    pros: "50Hz 保留 12.5~25Hz 爪子冲击，反超 25Hz 6轴级联，单模无需开关陀螺仪",
    cons: "2s 窗口对 24h 极弱走路段仍有少量误报（待 16s M2M 替代）",
    status: "ok", verdict: "⭐ 端侧 M2O 最优解（0 陀螺仪）",
  },
  {
    key: "edge_causal_m2m_16s", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "EdgeCausalMSTCN-M2M (50Hz 纯3轴 16s) 🚀", rep: "edge_3ax_50hz_causal_mstcn_m2m_16s (20.6 KB)", io: "M2M",
    perf: "零泄漏 4套盲测 74.2% / 66.8%(+3.7pp) · TP=239(+40!) · #23=82.5% · 12-19拦8/8",
    pros: "因果空洞卷积环形缓冲流式 16s 视野，RAM 仅 ~9KB / 0陀螺仪 / 12-19走路误报全拦！",
    cons: "首版 FP 偏高（102），下一轮调阈值+补负例可直冲 78~80%+",
    status: "ok", verdict: "🚀 端侧 16s 流式 M2M 首版突破（极具潜力）",
  },
  {
    key: "edge_causal_m2m_16s_ssl_v2_d32", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "EdgeCausalMSTCN-M2M SSL-v2 d32 (50Hz 纯3轴 16s)", rep: "#125 · 20.1 KB int8 (17.1K)", io: "M2M",
    perf: "零泄漏 4套盲测 78.4% / 71.6% (+3.7/+4.2pp) · TP=242(+6) FP=80(-21) · #23=87.3% #31=75.8% · 12-19拦8/8",
    pros: "同体积 20.1KB！4模型M2M教师从520个无标注连续CSV自动捞2333条伪标签+FP加权，实现真抓挠不掉反升、误报暴降",
    cons: "仅扫了 2.7% 无标注数据，继续扩量有望再涨",
    status: "ok", verdict: "⭐ 同体积(20KB)量产强推",
  },
  {
    key: "edge_causal_m2m_16s_ssl_v2_d48", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "EdgeCausalMSTCN-M2M SSL-v2 d48 (50Hz 纯3轴 16s) 🏆", rep: "#126 · 39.0 KB int8 (36.4K)", io: "M2M",
    perf: "零泄漏 4套盲测 79.3% / 71.9% (+4.6/+4.5pp) · TP=237(+1) FP=66(-35!) · #23=87.8% #31=76.0% #32=84.7% · 12-19拦8/8",
    pros: "纯3轴 0陀螺仪 39KB(仅占GR5515 15% Flash)，直接反超早期6轴服务端#110 ASFormer(77.3%/69.9%)！",
    cons: "需在 GR5515 板端实测 SRAM 与 16s 因果流式耗时",
    status: "ok", verdict: "v2 阶段冠军（已被半年 SSL-v3 超越）",
  },
  {
    key: "srv_m2m_ens5_ssl_v3", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "5-Model M2M Ensemble SSL-v3 (半年5.4万样本自训练) 👑", rep: "#127 单模 84.5% / #128 五模融合 84.9%", io: "M2M",
    perf: "零泄漏 4套盲测 84.9% / 79.7% (thr=0.75时≥0.5破80.3%!) · TP=247 FP仅40 · #23=92.2% #32=90.3% · 12-19拦8/8",
    pros: "跨8~12月3620个CSV自动挖掘21176条伪标签+难负例，单模(84.5%)即超旧4模融合，五模融合刷新天花板且已接入App数据交付",
    cons: "需服务端 6 轴 50Hz GPU 推理（单文件 ~20ms）",
    status: "ok", verdict: "👑 服务端天花板 & 端侧蒸馏总教师",
  },
  {
    key: "edge_causal_m2m_16s_ssl_v3_d32", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "EdgeCausalMSTCN-M2M SSL-v3 d32 (50Hz 纯3轴 16s) 🚀", rep: "#129 · 20.1 KB int8 (17.1K)", io: "M2M",
    perf: "零泄漏 4套盲测 80.3% / 73.5% · TP=249 FP=76 · #23=88.1% #24=74.8% #31=76.2% #32=84.7% · 12-19拦8/8",
    pros: "仅 20.1KB Flash / 9KB RAM / 0陀螺仪！半年自训练+EMA首次让20KB纯3轴小模型突破80%盲测大关",
    cons: "FP 略高于 d48 (76 vs 57~70)",
    status: "ok", verdict: "⭐ 20KB 极致轻量量产档",
  },
  {
    key: "edge_causal_m2m_16s_ssl_v3_d48", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "EdgeCausalMSTCN-M2M SSL-v3 d48 (50Hz 纯3轴 16s) 👑", rep: "#130 · 39.0 KB int8 (36.4K) | 对照 #131 d64(65KB)=81.0%", io: "M2M",
    perf: "零泄漏 4套盲测 81.5% / 74.4% (thr=0.70时 80.1% / 75.6% FP仅57, #23=91.0%!) · 12-19拦8/8",
    pros: "39KB 仅占 GR5515 15% Flash，0陀螺仪保30天续航，反超64.9KB大档(81.0%)及旧6轴服务端#110(+4.2pp)，已接入App数据交付",
    cons: "下一步在 GR5515 开发板实测 int8 流式环形缓冲耗时",
    status: "mid", verdict: "二分类M2M上限（8套负例集FP=164，已升级6分类SSL-v4）",
  },
  {
    key: "srv_6cls_m2m_ssl_v4", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "6-Class 16s M2M SSL-v4 (12套盲测零泄漏·24h全谱系)", rep: "#134 单模(FP仅22) 84.1%/80.9% | #135 四模融合 86.1%/81.0%", io: "M2M",
    perf: "12套零泄漏: 主盲测 86.1% / 81.0% · #34影棚舔啃 0/80 · #35静止摘戴 0/80（#33行走尚余18条误报）",
    pros: "6分类(静止/行走/舔啃/进食/甩头/抓挠)竞争抑制+局部静置门限，彻底消灭平直线/拿起项圈/舔毛误报",
    cons: "3.8~4.4Hz 快步小跑与 13s 跨静音段粘连已在 SSL-v5 彻底解决",
    status: "mid", verdict: "已升级 13套盲测 SSL-v5",
  },
  {
    key: "edge_causal_6cls_m2m_v4", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "EdgeCausalMSTCN-6Cls-M2M SSL-v4 (50Hz 纯3轴 16s)", rep: "#133 d48(39.7KB) 79.5%/76.4% | #132 d32(20.6KB) 78.4%/74.9%", io: "M2M",
    perf: "主盲测 79.5%/76.4% · 8套负例集误报 164→86(-48%)，但 lulu 4Hz 快步小跑仍有误报",
    pros: "纯3轴 0陀螺仪 39.7KB/20.6KB，6分类竞争头+Self-HNM第二轮自抑制",
    cons: "快步小跑频段(3.8~4.4Hz)误报已在 SSL-v5 清零(#33行走16→0/100)",
    status: "mid", verdict: "已升级 13套盲测 SSL-v5",
  },
  {
    key: "srv_6cls_m2m_ssl_v5", cat: "srv_dl", catLabel: "服务端深度学习",
    arch: "6-Class 16s M2M SSL-v5 (13套盲测零泄漏·防快步小跑+低谷切分) 👑", rep: "#138 单模 85.2%/81.0% (FP仅26!) | #139 四模融合 84.9%/81.1%新高", io: "M2M",
    perf: "13套(814 CSV)零泄漏: 单模 85.2%/81.0%(+1.1pp, TP=244) · 融合 IoU≥0.5 破 81.1% · #33行走 18→1/100 · #34舔啃 0/80 · #35静止 0/80 · #36快步扒笼 0/71!",
    pros: "半年快步小跑专桶难负例+扒笼过采样+能量低谷切分(merge_gap=0.8s)，12-19 服务端 8/8 行走误报 100% 清零且长段粘连精准剥离出 3.8s 真抓挠",
    cons: "需服务端 6 轴 50Hz GPU 推理",
    status: "ok", verdict: "👑 服务端当前总冠军 & 13套零泄漏总教师",
  },
  {
    key: "edge_causal_6cls_m2m_v5", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "EdgeCausalMSTCN-6Cls-M2M SSL-v5 (50Hz 纯3轴 16s·防快步小跑) 👑", rep: "#137 d48(39.7KB) 78.3%/73.7% | #136 d32(20.6KB) 76.6%/72.3%", io: "M2M",
    perf: "13套零泄漏: #23小狗 86.3% / #24中大犬 74.4%(+2.1pp) · 9套防误报集 97→72~76 (#33行走 16→0/100! #35静止 0/80 #36快步扒笼 8→1/71) · 12-19端侧误报拦 14/15!",
    pros: "纯3轴 0陀螺仪 39.7KB/20.6KB，彻底打穿 3.8~4.4Hz 快步小跑与甩身误报痛点，行走测试集 100 窗 0 误报，保住 30 天续航",
    cons: "下一步导出 int8 C 环形缓冲在 GR5515 开发板实测资源",
    status: "ok", verdict: "👑 端侧量产定型总冠军（纯3轴·行走0误报）",
  },
  {
    key: "sym_m2m", cat: "edge_dl", catLabel: "端侧轻量模型",
    arch: "SymTinyMSTCN-M2M (对称逐帧输出)", rep: "edge_m2m_sym_mstcn_l (57.8 KB)", io: "M2M",
    perf: "4套盲测 IoU≥0.3 F1 55.7% / IoU≥0.5 36.3%",
    pros: "每 2 秒推一次即可每 80ms 逐帧输出，理论上算力省 8 倍",
    cons: "现有训练集为稀疏标注（未标区冲突）+ 丢失 6 轴老师软概率蒸馏，实测大幅落后 2s 蒸馏版",
    status: "no", verdict: "当前稀疏数据下暂不采用",
  },
];

interface EdgeTierRow {
  key: string;
  tier: string;
  winIo: string;
  flash: string;
  ram: string;
  macs: string;
  latency: string;
  power: string;
  f1_03: string;
  f1_05: string;
  boundary: string;
  prosCons: string;
  rec: "star" | "ok" | "mid" | "no";
}

const EDGE_TIER_ROWS: EdgeTierRow[] = [
  {
    key: "mlgate_v5_d48", tier: "⚡ LightGBM(15树·3.2KB) + SSL-v5-d48（两级级联·推荐量产）", winIo: "0.64s LGBM → 16s M2M",
    flash: "47.0 KB (18.8%)", ram: "8.8KB 缓冲 (~13–16KB)", macs: "常驻128点FFT+15树 / 按需d48", latency: "常驻<0.25ms / 唤醒4.5–9ms", power: "常规0.13–0.39 / 重度≤0.90 mAh/天*",
    f1_03: "77.2% (#33行走0/100)", f1_05: "73.7% (+0.3pp)", boundary: "防误报78/746 · 12-19拦14/15",
    prosCons: "按12h活动+178狗·天抓挠分布实测：常规犬(抓挠≤10m/天,唤醒0.6~1h) 0.13~0.39mAh/天；重度瘙痒极值犬(小黄27m/228次,唤醒1.8~2.5h) 0.35~0.90mAh/天(较单模2~4.1mAh省78%~90%)，已上 App 数据交付", rec: "star",
  },
  {
    key: "mlgate_v5_d32", tier: "⚡ LightGBM(15树·3.2KB) + SSL-v5-d32（极小两级级联·0掉召回）", winIo: "0.64s LGBM → 16s M2M",
    flash: "25.4 KB (10.2%)", ram: "5.9KB 缓冲 (~9–12KB)", macs: "常驻128点FFT+15树 / 按需d32", latency: "常驻<0.25ms / 唤醒2.1–4.2ms", power: "常规0.08–0.21 / 重度≤0.35 mAh/天*",
    f1_03: "77.0% (+0.1pp, TP212/212)", f1_05: "73.0% (+0.1pp)", boundary: "防误报72/746 · 行走0/100",
    prosCons: "212条真抓挠 0 漏检！按12h活动实测：常规犬(唤醒0.4~1h) 0.08~0.21mAh/天；重度瘙痒极值犬(27m/228次,唤醒1.6~1.9h) 也仅 0.17~0.35mAh/天(稳压<0.4mAh)，已上 App 数据交付", rec: "star",
  },
  {
    key: "ssl_v5_d48", tier: "👑 SSL-v5-d48（App端侧主力·50Hz 纯3轴）", winIo: "16s · M2M (流式)",
    flash: "39.7~43.8 KB (17.5%)", ram: "8.8KB 缓冲 (~13–16KB)", macs: "36.0K/80ms (0.45M/s)", latency: "~4.5–9 ms / 80ms*", power: "~0.9–1.6 mAh/天*",
    f1_03: "78.3% (#23=86.3%)", f1_05: "73.7%", boundary: "防误报76/746 · 行走0/100",
    prosCons: "13套零泄漏总冠军！#33行走0/100、#35静止0/80、#36快步扒笼1/71，12-19端侧误报拦14/15；*功耗/耗时为理论估算，待导出int8纯C上板实测", rec: "star",
  },
  {
    key: "ssl_v5_d32", tier: "🚀 SSL-v5-d32（App端侧极小·50Hz 纯3轴）", winIo: "16s · M2M (流式)",
    flash: "20.6~22.2 KB (8.9%)", ram: "5.9KB 缓冲 (~9–12KB)", macs: "16.9K/80ms (0.21M/s)", latency: "~2.1–4.2 ms / 80ms*", power: "~0.5–0.9 mAh/天*",
    f1_03: "76.6% (#23=84.7%)", f1_05: "72.3%", boundary: "防误报72/746 · 行走0/100",
    prosCons: "Flash/算力仅 d48 一半，9套防误报更低(72/746)，直压 <1 mAh/天，为 BLE/OTA/飞轮留足余量；*待导出int8纯C上板实测", rec: "star",
  },
  {
    key: "s4cls", tier: "🏆 Tiny-MSTCN-s-4cls（4类专精单模·新冠军）", winIo: "2s · M2O",
    flash: "16.4 KB (6.6%)", ram: "6.2 KB (12.4%)", macs: "0.44M (440K)", latency: "~14 ms (7%)", power: "0.81 mAh/天",
    f1_03: "77.0% (FP仅35)", f1_05: "69.2% (s=0.50)", boundary: "IoU 0.83 · 0.38/0.34s · 0.92×",
    prosCons: "全面反超现网 v11 (75.0%/67.5%)，小狗 #23 飙至 84.1%！无需级联、单模直压 <1 mAh/天，量产首选", rec: "star",
  },
  {
    key: "l4cls", tier: "Tiny-MSTCN-l-4cls（4类大模对照）", winIo: "2s · M2O",
    flash: "71.2 KB (28.5%)", ram: "6.2 KB (12.4%)", macs: "2.81M", latency: "~88 ms (44%)", power: "5.16 mAh/天",
    f1_03: "73.3% (FP 52)", f1_05: "65.1%", boundary: "IoU 0.82 · ~0.4s",
    prosCons: "4类任务下 58K 参数过拟合(训练acc 95.2%)，反而不如 9.2KB 的 s-4cls 泛化好，不推荐", rec: "no",
  },
  {
    key: "n", tier: "Tiny-MSTCN-n（哨兵档）", winIo: "2s · M2O",
    flash: "11.5 KB (4.6%)", ram: "6.2 KB (12.4%)", macs: "0.26M (260K)", latency: "~8 ms (4%)", power: "0.47 mAh/天",
    f1_03: "69.8% (FP仅32)", f1_05: "63.9%", boundary: "IoU 0.85 · ~0.4s",
    prosCons: "极省电、误报最低；召回偏保守 → 极适合做 24h 常驻初筛哨兵", rec: "ok",
  },
  {
    key: "s", tier: "Tiny-MSTCN-s（极简单模）", winIo: "2s · M2O",
    flash: "16.4 KB (6.6%)", ram: "6.2 KB (12.4%)", macs: "0.44M (440K)", latency: "~14 ms (7%)", power: "0.81 mAh/天",
    f1_03: "71.6% (TP 196)", f1_05: "62.3%", boundary: "IoU 0.85 · 0.43/0.33s",
    prosCons: "单模型即压进 1 mAh/天 预算，接入最简单；适合嵌入式第一版快速联调", rec: "ok",
  },
  {
    key: "m", tier: "Tiny-MSTCN-m（中档）", winIo: "2s · M2O",
    flash: "30.3 KB (12.1%)", ram: "6.2 KB (12.4%)", macs: "1.45M", latency: "~45 ms (23%)", power: "2.66 mAh/天",
    f1_03: "72.8% (TP 214)", f1_05: "65.3%", boundary: "IoU 0.84 · ~0.4s",
    prosCons: "召回高、耗时适中；但单跑功耗超 1 mAh/天，性价比不如 n+l 级联", rec: "mid",
  },
  {
    key: "l", tier: "Tiny-MSTCN-l（顶配单模）", winIo: "2s · M2O",
    flash: "71.2 KB (28.5%)", ram: "6.2 KB (12.4%)", macs: "2.81M", latency: "~88 ms (44%)", power: "5.16 mAh/天",
    f1_03: "73.2% (TP 211 / FP 59)", f1_05: "68.0%", boundary: "IoU 0.85 · 0.43/0.38s · 1.00×",
    prosCons: "3 轴 25Hz 精度天花板，起止误差比 6 轴老师还紧；单跑耗电略高，需配 n 档级联", rec: "ok",
  },
  {
    key: "nl", tier: "n + l 两级级联（9类多行为备用）", winIo: "2s · M2O",
    flash: "79.4 KB (31.8%)", ram: "6.2 KB (12.4%)", macs: "均 0.30M / 峰 2.81M", latency: "均 9ms / 峰 88ms", power: "~0.72 mAh/天",
    f1_03: "73.2% (顶配精度)", f1_05: "68.0%", boundary: "IoU 0.85 · 0.4s · 1.00×",
    prosCons: "9类多行为需兼顾饮食/甩头时的备用方案；纯抓挠交付已被 s-4cls 单模全面反超", rec: "ok",
  },
  {
    key: "x", tier: "Tiny-MSTCN-x（顶格对照）", winIo: "2s · M2O",
    flash: "109.8 KB (44%)", ram: "17.0 KB (34%)", macs: "5.42M", latency: "~169 ms (85%)", power: "9.94 mAh/天",
    f1_03: "72.8% (FP 77)", f1_05: "66.4%", boundary: "IoU 0.84 · 0.43/0.38s",
    prosCons: "召回最高(217)但 3 轴信息已饱和，参数翻倍反增误报，不推荐", rec: "no",
  },
  {
    key: "l4s", tier: "Tiny-MSTCN-l-4s（4s长窗对照）", winIo: "4s · M2O",
    flash: "57.8 KB (23%)", ram: "29.2 KB (58%)", macs: "5.62M", latency: "~176 ms (88%)", power: "5.16 mAh/天",
    f1_03: "72.9% (最优阈值)", f1_05: "66.4%", boundary: "IoU 0.80 · 0.61/0.58s · 1.11×",
    prosCons: "RAM 与耗时翻倍，4s 窗把事件边界拉胖到 1.11×，严标 F1 反而下降", rec: "no",
  },
  {
    key: "m2m", tier: "SymTinyMSTCN-l-M2M（逐帧对照）", winIo: "4s · M2M",
    flash: "57.8 KB (23%)", ram: "29.2 KB (58%)", macs: "5.62M / 2s", latency: "~176 ms / 2s", power: "~2.5 mAh/天",
    f1_03: "55.7%", f1_05: "36.3%", boundary: "IoU 0.57 · 1.17/1.98s",
    prosCons: "当前稀疏标注数据集下背景标签冲突严重且缺少 6 轴蒸馏，不采用", rec: "no",
  },
];


interface PowerTierRow {
  key: string;
  dogType: string;
  scratchDur: string;
  wakeHours: string;
  d32Power: string;
  d48Power: string;
  highlight?: "ok" | "warn";
}

const POWER_TIER_ROWS: PowerTierRow[] = [
  {
    key: "p1",
    dogType: "① 健康 / 常规中大型犬（占大多数，如巴利 / lulu / 平安 / 小白1 / 旺财1）",
    scratchDur: "0.3 ~ 4 min（3~50 次）",
    wakeHours: "0.4 ~ 1.0 h",
    d32Power: "0.08 ~ 0.21 mAh/天",
    d48Power: "0.13 ~ 0.39 mAh/天",
    highlight: "ok",
  },
  {
    key: "p2",
    dogType: "② 中度抓挠犬（如大黑，实测 12.0h 活动）",
    scratchDur: "~8 ~ 10 min（~80 次）",
    wakeHours: "0.7 ~ 1.0 h",
    d32Power: "0.10 ~ 0.21 mAh/天",
    d48Power: "0.17 ~ 0.39 mAh/天",
    highlight: "ok",
  },
  {
    key: "p3",
    dogType: "③ 重度瘙痒极值犬 / 高步频小型犬（如小黄 27.2m / 小七 23.8m / 小满）",
    scratchDur: "24 ~ 27 min（~230 次）",
    wakeHours: "1.6 ~ 2.5 h",
    d32Power: "0.17 ~ 0.35 mAh/天（✅ 仍稳压 <0.4 mAh）",
    d48Power: "0.35 ~ 0.90 mAh/天（⚠️ 超出 0.4，最高近 0.9 mAh，仍在 ≤1 mAh 预算内，比单模省 78%）",
    highlight: "warn",
  },
  {
    key: "p4",
    dogType: "④ 理论极端上限（假设重度皮肤病狂挠 1 小时）",
    scratchDur: "60 min（~500 次）",
    wakeHours: "~4.0 h",
    d32Power: "0.36 ~ 0.69 mAh/天",
    d48Power: "0.72 ~ 1.41 mAh/天",
  },
];

export default function ModelCatalogOverview() {
  const [cat, setCat] = useState<string>("all");
  const filteredArch = cat === "all" ? ARCH_ROWS : ARCH_ROWS.filter((r) => r.cat === cat);

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
        <Card size="small">
          <Text type="secondary" style={{ fontSize: 12 }}>服务端主力（6 轴 50Hz · 16s 六分类 M2M）</Text>
          <div style={{ fontSize: 20, fontWeight: 700, color: "#52c41a", marginTop: 2 }}>#138/#139 SSL-v5</div>
          <Text type="secondary" style={{ fontSize: 12 }}>13套零泄漏 F1 <b>85.2%</b> / IoU≥0.5 <b>81.1%</b> · 行走误报 1/100</Text>
        </Card>
        <Card size="small">
          <Text type="secondary" style={{ fontSize: 12 }}>端侧量产定型（GR5515 纯 3 轴 50Hz · 0陀螺仪）</Text>
          <div style={{ fontSize: 20, fontWeight: 700, color: "#1677ff", marginTop: 2 }}>#137 SSL-v5-d48 (39.7KB)</div>
          <Text type="secondary" style={{ fontSize: 12 }}>盲测 <b>78.3%/73.7%</b> (#23小狗 <b>86.3%</b>) · 行走误报 <b>0/100</b></Text>
        </Card>
        <Card size="small">
          <Text type="secondary" style={{ fontSize: 12 }}>全 8-bit 纯 C 引擎实测占用</Text>
          <div style={{ fontSize: 20, fontWeight: 700, color: "#13c2c2", marginTop: 2 }}>16.4 KB / 6.2 KB RAM</div>
          <Text type="secondary" style={{ fontSize: 12 }}>预算 250KB Flash / 50KB RAM / 200ms（单次仅 14ms）</Text>
        </Card>
        <Card size="small">
          <Text type="secondary" style={{ fontSize: 12 }}>300 mAh / 30 天续航评估</Text>
          <div style={{ fontSize: 20, fontWeight: 700, color: "#faad14", marginTop: 2 }}>~0.81 mAh / 天</div>
          <Text type="secondary" style={{ fontSize: 12 }}>AI ≤1 mAh/天 + BLE 200B 打包 &lt;0.05 mAh/天</Text>
        </Card>
      </div>

      <Card
        size="small"
        title="一、全路线模型架构横向对比（机器学习 vs 服务端深度学习 vs 端侧轻量架构）"
        extra={
          <Segmented
            size="small"
            value={cat}
            onChange={(v) => setCat(String(v))}
            options={[
              { value: "all", label: "全部 (12)" },
              { value: "ml", label: "传统机器学习 (2)" },
              { value: "srv_dl", label: "服务端深度学习 (5)" },
              { value: "edge_dl", label: "端侧轻量模型 (5)" },
            ]}
          />
        }
      >
        <Table
          size="small"
          pagination={false}
          dataSource={filteredArch}
          scroll={{ x: 1050 }}
          columns={[
            {
              title: "路线", dataIndex: "catLabel", width: 110,
              render: (v: string, r: ArchRow) => (
                <Tag color={r.cat === "ml" ? "default" : r.cat === "srv_dl" ? "blue" : "purple"}>{v}</Tag>
              ),
            },
            {
              title: "模型架构 & 代表版本", width: 220,
              render: (_: unknown, r: ArchRow) => (
                <div>
                  <div style={{ fontWeight: 600 }}>{r.arch}</div>
                  <div style={{ fontSize: 11.5, color: "#888" }}>{r.rep}</div>
                </div>
              ),
            },
            {
              title: "输出形态", dataIndex: "io", width: 95,
              render: (v: "M2O" | "M2M") => (
                <Tag color={v === "M2M" ? "magenta" : "geekblue"}>{v === "M2M" ? "M2M 逐帧" : "M2O 整窗"}</Tag>
              ),
            },
            { title: "实测性能效果", dataIndex: "perf", width: 210 },
            { title: "核心优点", dataIndex: "pros", width: 200 },
            { title: "核心缺点 / 局限", dataIndex: "cons", width: 220 },
            {
              title: "结论", width: 160,
              render: (_: unknown, r: ArchRow) => (
                <Tag color={r.status === "ok" ? "green" : r.status === "mid" ? "orange" : "red"} style={{ whiteSpace: "normal", lineHeight: 1.4 }}>
                  {r.verdict}
                </Tag>
              ),
            },
          ]}
        />
      </Card>

      <Card
        size="small"
        title="二、端侧 Tiny-MSTCN / SSL-v5 同架构不同尺寸与窗口规格选型表（GR5515 预算：Flash ≤250KB / RAM ≤50KB / 耗时 ≤200ms / AI ≤1mAh/天）"
      >
        <Table
          size="small"
          pagination={false}
          dataSource={EDGE_TIER_ROWS}
          scroll={{ x: 1100 }}
          columns={[
            {
              title: "规格档位", dataIndex: "tier", width: 200,
              render: (v: string, r: EdgeTierRow) => (
                <span style={{ fontWeight: r.rec === "star" ? 700 : 600, color: r.rec === "star" ? "#52c41a" : undefined }}>{v}</span>
              ),
            },
            {
              title: "窗 / 形态", dataIndex: "winIo", width: 95,
              render: (v: string) => <Tag color={v.includes("M2M") ? "magenta" : "geekblue"}>{v}</Tag>,
            },
            { title: "Flash (全8-bit)", dataIndex: "flash", width: 120 },
            { title: "静态 RAM", dataIndex: "ram", width: 115 },
            { title: "计算量 (MACs)", dataIndex: "macs", width: 120 },
            { title: "GR5515 耗时", dataIndex: "latency", width: 115 },
            { title: "日均 AI 功耗", dataIndex: "power", width: 105 },
            { title: "IoU≥0.3 F1", dataIndex: "f1_03", width: 135 },
            { title: "IoU≥0.5 F1", dataIndex: "f1_05", width: 85 },
            { title: "中位 IoU / 误差", dataIndex: "boundary", width: 145 },
            { title: "优缺点 & 推荐定位", dataIndex: "prosCons", width: 240 },
          ]}
        />
      </Card>

      <Card
        size="small"
        title="三、按「12 小时活动 + 不同抓挠强度」分级耗电账本（GR5515 ~3.0mA 推理增量 · 178 狗·天实测分布）"
      >
        <div style={{ fontSize: 12.5, lineHeight: 1.75, marginBottom: 10, color: "rgba(255,255,255,0.78)" }}>
          <div>• <b>常驻哨兵（固定项，按 12h 活动计）</b>：<code>LightGBM(15棵树×深度4 · 345节点 · 3.2KB Flash · 44维时频特征 · 0.64s步长)</code> ≈ <b>0.04 ~ 0.05 mAh/天</b></div>
          <div>• <b>第二级 <code>SSL-v5</code> 唤醒单价</b>：<code>d32</code> 每唤醒 1 小时 <b>0.08 ~ 0.16 mAh</b>；<code>d48</code> 每唤醒 1 小时 <b>0.17 ~ 0.34 mAh</b>（理论估算，不含 BLE 常规广播基线，待导出 int8 纯 C 上板实测）</div>
        </div>
        <Table
          size="small"
          pagination={false}
          dataSource={POWER_TIER_ROWS}
          scroll={{ x: 960 }}
          columns={[
            {
              title: "12 小时活动下的狗类型",
              dataIndex: "dogType",
              width: 280,
              render: (v: string) => <span style={{ fontWeight: 600 }}>{v}</span>,
            },
            { title: "每天抓挠时长 / 次数", dataIndex: "scratchDur", width: 155 },
            { title: "每天唤醒时长", dataIndex: "wakeHours", width: 115 },
            {
              title: "LightGBM(3.2KB) + SSL-v5-d32（对比单模 0.9~1.9 mAh）",
              dataIndex: "d32Power",
              width: 215,
              render: (v: string) => <span style={{ fontWeight: 600, color: "#52c41a" }}>{v}</span>,
            },
            {
              title: "LightGBM(3.2KB) + SSL-v5-d48（对比单模 2.0~4.1 mAh）",
              dataIndex: "d48Power",
              width: 280,
              render: (v: string, r: PowerTierRow) => (
                <span style={{ fontWeight: 600, color: r.highlight === "warn" ? "#faad14" : r.highlight === "ok" ? "#69b1ff" : undefined }}>
                  {v}
                </span>
              ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
