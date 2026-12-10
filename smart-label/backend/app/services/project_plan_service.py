"""算法项目整体规划、甘特图与周目标管理服务（持久化于 NAS 元数据目录）。"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

NAS_ROOT = os.getenv("NAS_ROOT", "/home/toky/ai_data")
PLAN_PATH = Path(NAS_ROOT) / "_smart_label_meta" / "project_plan.json"


def _default_plan() -> dict[str, Any]:
    return {
        "updated_at": int(time.time()),
        "timeline_start": "2026-05-01",
        "timeline_end": "2027-01-31",
        "phases": [
            {
                "id": "p1",
                "name": "阶段一：基础架构与数据闭环",
                "period": "2026.05 – 2026.07",
                "status": "done",
                "progress": 100,
                "goal": "搭建算法推理服务、时序/业务数据库与影棚采集链路，发布初版行为识别模型",
                "deliverables": [
                    {"title": "算法推理服务 & TDengine/MySQL 数据链路", "status": "done", "evidence": "algo_service 283 commits / database_infra 107 commits", "ones_key": "IMU-66"},
                    {"title": "影棚 USB 摄像头 + 小米 RTSP + IMU 并行采集方案", "status": "done", "evidence": "witmotion_imu & micam_dev 标准化落地", "ones_key": "IMU-96"},
                    {"title": "初版行为识别模型（活动 / 睡眠 / 未佩戴基础可用）", "status": "done", "evidence": "7.20–7.24 周报初版发布并接入入库汇总", "ones_key": "IMU-68"},
                ],
            },
            {
                "id": "p2",
                "name": "阶段二：自研标注平台、多狗场采集与 3 轴端侧验证",
                "period": "2026.08 – 2026.09",
                "status": "done",
                "progress": 100,
                "goal": "上线多人协作标注与视觉检索工具，打通影棚外狗场采集，验证 3 轴纯加速度计端侧可行性",
                "deliverables": [
                    {"title": "自研 smart-label 多人标注/审核/退回/拆段平台", "status": "done", "evidence": "label_infra 1357 commits，支持多机位多 IMU 同步标注", "ones_key": "IMU-112"},
                    {"title": "视觉辅助标注（以图搜图 / 英文描述检索 / 部位二级标签）", "status": "done", "evidence": "9.14 周报上线，解决部位级数据冷启动", "ones_key": "IMU-92"},
                    {"title": "深圳龙岗狗场 6 犬 × 12 天连续采集与设备回收", "status": "done", "evidence": "单间时长 ≥18h 画面验证达标，新个体入库", "ones_key": "IMU-99"},
                    {"title": "3 轴端侧 C 代码推理与抓挠部位（头部/躯干）可行性验证", "status": "done", "evidence": "PC 模拟板上 C 代码通过，统一训练/推理降采样链", "ones_key": "IMU-75"},
                ],
            },
            {
                "id": "p3",
                "name": "阶段三：端侧交付包、独立评测与 90%+ 抓挠突破",
                "period": "2026.10 – 2026.11",
                "status": "done",
                "progress": 100,
                "goal": "交付保密编译库（推理+调度），建成严格隔离测试集，抓挠识别稳过 90% 并适配 GR5515",
                "deliverables": [
                    {"title": "端侧推理库 & 调度库 Keil ARMCC5 保密编译包交付", "status": "done", "evidence": "板上自检 17/17、逐窗对齐，调度库 PC 10 场景全过", "ones_key": "IMU-75"},
                    {"title": "佛山博朗旺狗场 4 机位部署（6 犬室内 + 户外干扰采集）", "status": "done", "evidence": "累计 12h 抓挠 + 5h 舔舐/甩身/进食负例入库", "ones_key": "IMU-100"},
                    {"title": "独立测试集（11-27-测试集 197 段）与自动化测试报告", "status": "done", "evidence": "佛山 6 犬 100% 人工核对，含波形回放与板端资源表", "ones_key": "IMU-104"},
                    {"title": "端侧 28Hz 1D-CNN 抓挠突破 91.6%（#74）& 4.8KB 超轻量突破（#79）", "status": "done", "evidence": "窗口级 F1 91.6% / 准确率 92.4%，GR5515 包已发刘工", "ones_key": "IMU-104"},
                    {"title": "五步智能批量清洗引擎（12 核零信号扫描 / 空洞切割）", "status": "done", "evidence": "label_infra 11.27 上线，自动剔除 NO_SIGNAL 脏段", "ones_key": "IMU-83"},
                ],
            },
            {
                "id": "p4",
                "name": "阶段四：实板联调、皮肤评估落地与工程运维（当前阶段）",
                "period": "2026.12",
                "status": "in_progress",
                "progress": 55,
                "goal": "完成采集运维自动化与皮肤评估体系定型，推进 GR5515 实板验收、皮肤系统测试与吠叫负例补齐",
                "deliverables": [
                    {"title": "4 机位蓝牙智能漫游、防崩 4 项改造、采集看板告警 & 双通道 NAS 同步", "status": "done", "evidence": "12.03–12.04 全量上线，4 台采集机远程免人工运维", "ones_key": "IMU-82"},
                    {"title": "狗档案 S0/S1/S2 皮肤评估体系与同笼换狗日期隔离（久久→富贵）", "status": "done", "evidence": "12.04 数据库迁移上线，全站犬名实时同步", "ones_key": "IMU-108"},
                    {"title": "皮肤评估产品-算法协同方案（Whistle 0.65/h 校准 + 昼夜偏差防护）", "status": "done", "evidence": "imu_train 12.02–12.03 定稿，明确 S0/S1/S2 阈值", "ones_key": "IMU-109"},
                    {"title": "GR5515 实板联调（耗时 / 24h 功耗 / 犬只实测验证）", "status": "in_progress", "evidence": "已发刘工打包，待实板跑通并回测实测电流与耗时", "ones_key": "IMU-74"},
                    {"title": "皮肤健康评估 ML 版系统测试与双犬护理跟踪验证", "status": "in_progress", "evidence": "400 次兽医评级双路趋势对齐，待解决跳变与系统测试", "ones_key": "IMU-110"},
                    {"title": "补充 3h 吠叫及户外干扰负例，事件级准确率与 95%+ 冲刺", "status": "in_progress", "evidence": "当前事件级 72.2%，吠叫误判为抓挠待补样本消除", "ones_key": "IMU-103"},
                ],
            },
            {
                "id": "p5",
                "name": "阶段五：V1.0.0 量产发布验收 & 二期规划",
                "period": "2027.01+",
                "status": "pending",
                "progress": 0,
                "goal": "完成量产固件+算法+App 联调验收发布 V1.0.0，启动二期功耗优化与精细行为识别",
                "deliverables": [
                    {"title": "V1.0.0 量产发布（端侧算法 + 调度 + App 片段上报协议 + 皮肤评估）", "status": "pending", "evidence": "待实板验收与皮肤评估系统测试闭环", "ones_key": "IMU-79"},
                    {"title": "硬件遗留闭环（28Hz 采样率稳态控制 & 无 RTC 日漂移 40s 整改）", "status": "pending", "evidence": "依赖硬件侧确认整改方案", "ones_key": "IMU-81"},
                    {"title": "二期演进：动态自适应采样率、松动检测量产化、舔/啃/蹭部位识别", "status": "pending", "evidence": "纳入第二期需求池规划", "ones_key": "IMU-53"},
                ],
            },
        ],
        "gantt": [
            {"id": "g1", "track": "数据采集与运维", "title": "影棚 USB/RTSP + IMU 多路采集系统", "start": "2026-06-15", "end": "2026-07-25", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "witmotion_imu 标准化采集 + 音视频同步", "ones_key": "IMU-96"},
            {"id": "g2", "track": "数据采集与运维", "title": "深圳龙岗狗场 6 犬 × 12 天采集", "start": "2026-09-07", "end": "2026-09-25", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "6 犬 24h 稳定回传，单间 ≥18h 画面验证", "ones_key": "IMU-99"},
            {"id": "g3", "track": "数据采集与运维", "title": "佛山博朗旺 4 机位室内+户外 & 蓝牙漫游/双通道NAS运维", "start": "2026-10-27", "end": "2026-12-04", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "4 采集机监控墙、防崩 4 项、顶部告警、双通道 NAS 校验", "ones_key": "IMU-82"},
            {"id": "g4", "track": "数据标注与评测", "title": "自研 smart-label 标注/审核平台 + 视觉以图搜图", "start": "2026-08-17", "end": "2026-09-24", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "多人协作审核、拆段改类、以图搜图、文本检索", "ones_key": "IMU-112"},
            {"id": "g5", "track": "数据标注与评测", "title": "11-27 独立测试集(197段)、自动化评测报告与五步智能清洗", "start": "2026-11-16", "end": "2026-11-29", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "197 段严格隔离集、错例归因 HTML 报告、12 核零信号清洗", "ones_key": "IMU-102"},
            {"id": "g6", "track": "数据标注与评测", "title": "狗档案 S0/S1/S2 升级 & 吠叫/户外难负例补齐(目标 3h)", "start": "2026-11-28", "end": "2026-12-18", "progress": 55, "status": "in_progress", "owner": "Toky", "deliverable": "狗档案已上线；吠叫负例持续采集标注中", "ones_key": "IMU-102"},
            {"id": "g7", "track": "IMU 行为识别", "title": "基础行为识别（活动 / 睡眠 / 未佩戴检测）", "start": "2026-05-18", "end": "2026-09-18", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "服务端与端侧基础可用并完成入库统计修复", "ones_key": "IMU-67"},
            {"id": "g8", "track": "IMU 行为识别", "title": "抓挠识别 75%+ → 85%+ → 91.6%（准确率 92.4%）", "start": "2026-08-10", "end": "2026-11-29", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "12h 抓挠纠错 + 后处理门限修复 + 4.8KB 超轻量突破", "ones_key": "IMU-104"},
            {"id": "g9", "track": "IMU 行为识别", "title": "抓挠事件级准确率提升 & 冲刺 95%+ / 松动检测", "start": "2026-12-01", "end": "2026-12-31", "progress": 35, "status": "in_progress", "owner": "Toky", "deliverable": "消除吠叫误判，拉高短抓挠事件级检出率", "ones_key": "IMU-103"},
            {"id": "g10", "track": "端侧 TinyML 部署", "title": "3 轴端侧推理库 & 调度库 Keil ARMCC5 编译包交付", "start": "2026-09-14", "end": "2026-11-18", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "方向无关 int8 CNN + CMSIS-NN + Flash/BLE 调度库", "ones_key": "IMU-75"},
            {"id": "g11", "track": "端侧 TinyML 部署", "title": "GR5515 实板联调（耗时 / 24h 功耗 / 犬只实测）", "start": "2026-11-28", "end": "2026-12-20", "progress": 30, "status": "in_progress", "owner": "Toky", "deliverable": "配合刘工实板烧录验证，确认实测功耗与检出一致", "ones_key": "IMU-74"},
            {"id": "g12", "track": "皮肤健康评估", "title": "PM 规则版 1:1 复现 + Web 联动 + Whistle 基线校准方案", "start": "2026-08-17", "end": "2026-12-03", "progress": 100, "status": "done", "owner": "Toky", "deliverable": "规则+AI双流程、400次兽医评级对齐、昼夜偏差防护定稿", "ones_key": "IMU-109"},
            {"id": "g13", "track": "皮肤健康评估", "title": "ML 版皮肤评估系统测试、跳变修复与双犬护理验证", "start": "2026-12-04", "end": "2026-12-25", "progress": 40, "status": "in_progress", "owner": "Toky", "deliverable": "输出系统测试报告并完成前后端全链路联调", "ones_key": "IMU-110"},
            {"id": "g14", "track": "发布与风险", "title": "硬件风险跟进：28Hz 采样率波动 & 无 RTC 日漂移 40s", "start": "2026-11-02", "end": "2026-12-25", "progress": 40, "status": "risk", "owner": "Toky", "deliverable": "跟进硬件稳态控制与时钟校准方案闭环", "ones_key": "IMU-81"},
            {"id": "g15", "track": "发布与风险", "title": "V1.0.0 量产发布验收 & 第二期规划启动", "start": "2026-12-26", "end": "2027-01-25", "progress": 0, "status": "pending", "owner": "Toky", "deliverable": "算法 V1.0.0 正式发布，进入 V2.0.0 / 二期迭代", "ones_key": "IMU-79"},
        ],
        "weeks": [
            {
                "id": "w-2026-12-07",
                "label": "2026.12.07 – 12.13",
                "tag": "下周计划",
                "summary": "推进 GR5515 实板联调与功耗实测、开展皮肤评估系统测试、持续补齐吠叫难负例",
                "items": [
                    {"id": "w1207-1", "title": "协助嵌入式刘工完成 GR5515 新版端侧包（#74 / #79）实板烧录与联调", "detail": "验证单窗耗时、24h 推理电流及犬只实戴回传一致性", "outcome": "目标：产出实板验证记录", "status": "todo", "ones_key": "IMU-74"},
                    {"id": "w1207-2", "title": "开展皮肤健康评估算法系统测试（规则版 + ML 版 + 昼夜偏差防护）", "detail": "结合佛山狗场连续数据与双犬护理记录，修复结果跳变并核对 S0/S1/S2 触发准确率", "outcome": "目标：输出皮肤评估系统测试报告", "status": "todo", "ones_key": "IMU-110"},
                    {"id": "w1207-3", "title": "补齐吠叫及户外干扰难负例（目标累计 3h），复训降低吠叫误判", "detail": "利用佛山博朗旺户外机位与新入库数据做难例筛选复核", "outcome": "目标：事件级检出率进一步拉升，向 95%+ 靠拢", "status": "todo", "ones_key": "IMU-103"},
                    {"id": "w1207-4", "title": "补齐 4 号笼「富贵」完整狗档案信息与入库皮肤评估日期", "detail": "待狗场反馈后补全品种/年龄/入库照片与评估说明", "outcome": "目标：佛山 6 犬档案 100% 完整", "status": "todo", "ones_key": "IMU-108"},
                ],
            },
            {
                "id": "w-2026-11-30",
                "label": "2026.11.30 – 12.06",
                "tag": "本周",
                "summary": "完成采集运维全自动化、皮肤评估协同方案定稿、狗档案 S0/S1/S2 升级及 ONES 项目管理工作台上线",
                "items": [
                    {"id": "w1130-1", "title": "皮肤评估产品-算法协同方案与 Whistle 0.65/h 基线校准定稿", "detail": "完成 S0/S1/S2 绝对/相对双触发阈值、Day 1-7 解锁、16h 佩戴门限与 4 时段昼夜偏差防护", "outcome": "imu_train 已提交完整协同手册与可视化说明", "status": "done", "ones_key": "IMU-109"},
                    {"id": "w1130-2", "title": "多机蓝牙智能漫游 + 防崩 4 项改造 + 4 采集机反向 SSH 运维", "detail": "落地全局连接互斥锁、防扫崩、60s 室内防抢占、12s 缩略图心跳与影棚监控墙干净视频", "outcome": "4 台采集机全天候稳定运行，异常右上角红标告警", "status": "done", "ones_key": "IMU-82"},
                    {"id": "w1130-3", "title": "采集看板双通道并发清缓存与 NAS 字节级校验同步上线", "detail": "支持每台采集机清理/拷贝双队列并发、实时速度与 ETA、原子 .part 校验防损", "outcome": "替代人工拷盘，NAS 同步完整度可视化校验", "status": "done", "ones_key": "IMU-82"},
                    {"id": "w1130-4", "title": "狗档案升级：S0/S1/S2 入库+最新双日期评估 & 4 号笼久久→富贵换狗隔离", "detail": "支持按启用/停用日期隔离同笼历史样本，全站犬名实时同步", "outcome": "11.28 起样本自动归属富贵，久久历史数据完整保留", "status": "done", "ones_key": "IMU-108"},
                    {"id": "w1130-5", "title": "接入 ONES 并升级「项目管理」工作台（层级树 + 甘特图 + 周目标）", "detail": "同步补齐 5–12 月全部工作项状态与最新产出，建立可视化进度管理", "outcome": "ONES 完成度从 4.4% 实事求是更新至最新状态", "status": "done", "ones_key": "IMU-83"},
                    {"id": "w1130-6", "title": "跟进 GR5515 新版端侧包打包联调与吠叫负例补充", "detail": "持续跟进嵌入式排期与狗场吠叫片段采集", "outcome": "延续至下周重点推进", "status": "in_progress", "ones_key": "IMU-74"},
                ],
            },
            {
                "id": "w-2026-11-23",
                "label": "2026.11.23 – 11.29",
                "tag": "已完成",
                "summary": "独立测试集 197 段上线、端侧 1D-CNN 达 91.6%（4.8KB 超轻量突破）、GR5515 包发刘工、五步智能清洗上线",
                "items": [
                    {"id": "w1123-1", "title": "制作 11-27-测试集（佛山 6 犬 197 段）并上线自动化测试报告", "detail": "100% 人工核对与训练严格隔离，支持错例自动归因与同步波形回放", "outcome": "可分享 HTML 报告与板端资源对比表上线", "status": "done", "ones_key": "IMU-104"},
                    {"id": "w1123-2", "title": "端侧 3 轴 28Hz 1D-CNN 抓挠达标（91.6%）& 4.8KB 超轻量蒸馏突破", "detail": "#74 未见过集窗口 F1 91.6%（准确率 92.4%）；#79 4.8KB / 101K MACs 反超 50.9KB", "outcome": "GR5515 占 58.6KB Flash / 12.1KB RAM，已发刘工打包", "status": "done", "ones_key": "IMU-75"},
                    {"id": "w1123-3", "title": "上线五步智能批量清洗引擎（12 核零信号扫描 / 空洞切割）", "detail": "100x C-engine 预筛零信号 CSV，防止脏数据污染训练集", "outcome": "数据池自动排除 NO_SIGNAL 片段", "status": "done", "ones_key": "IMU-83"},
                    {"id": "w1123-4", "title": "抓挠后处理物理门限误杀修复", "detail": "三轴功率谱算节律占比、高置信豁免、中大型犬加速度上限放宽至 8.0g", "outcome": "消除中大型犬剧烈抓挠误杀", "status": "done", "ones_key": "IMU-73"},
                ],
            },
            {
                "id": "w-2026-11-16",
                "label": "2026.11.16 – 11.22",
                "tag": "已完成",
                "summary": "抓挠纠错数据全部核对入库（累计 12h + 5h 负例），准确率稳定 90+；选定双犬护理跟踪皮肤变化",
                "items": [
                    {"id": "w1116-1", "title": "全部存量抓挠纠错数据核对入库（累计 12h）+ 补充 5h 干扰负例", "detail": "覆盖舔舐、甩身子、吃饭喝水等常见混淆动作", "outcome": "抓挠准确率稳定在 90+", "status": "done", "ones_key": "IMU-104"},
                    {"id": "w1116-2", "title": "选定 2 只犬开展皮肤护理跟踪，配合后端调整皮肤与抓挠接口", "detail": "持续跟踪护理前后抓挠变化与皮肤评估曲线", "outcome": "双犬护理观察启动", "status": "done", "ones_key": "IMU-110"},
                ],
            },
            {
                "id": "w-2026-11-09",
                "label": "2026.11.09 – 11.15",
                "tag": "已完成",
                "summary": "抓挠准确率首次突破 90%+；兽医完成 400 次皮肤评级双路对齐；佛山户外采集部署启动",
                "items": [
                    {"id": "w1109-1", "title": "完成 8h 抓挠人工标注审核，模型准确率突破 90%+", "detail": "离线指标首次稳定过 90% 门槛", "outcome": "达成 85+ 阶段里程碑", "status": "done", "ones_key": "IMU-104"},
                    {"id": "w1109-2", "title": "兽医完成 400 次图片皮肤评级，验证 IMU 与视觉双路趋势一致", "detail": "基础趋势吻合，识别出少量跳变问题纳入后续调优", "outcome": "双路皮肤评估逻辑验证通过", "status": "done", "ones_key": "IMU-110"},
                    {"id": "w1109-3", "title": "佛山博朗旺户外干扰场景现场部署完成并开录", "detail": "电脑 3 单路 cam7 + 12 路 IMU 户外模式上线", "outcome": "户外负例来源打通", "status": "done", "ones_key": "IMU-100"},
                ],
            },
            {
                "id": "w-2026-10-26",
                "label": "2026.10.26 – 11.06",
                "tag": "已完成",
                "summary": "端侧推理+调度两大工程以 Keil ARMCC5 编译包交付刘工；皮肤评估规则+AI 初测通过",
                "items": [
                    {"id": "w1026-1", "title": "端侧推理库 Keil ARMCC5 编译包交付并通过板上自检（17/17）", "detail": "静置 784/784、动态 62/62 逐窗口与 PC 一致；升级方向无关模型", "outcome": "真实板子跑通推理", "status": "done", "ones_key": "IMU-75"},
                    {"id": "w1026-2", "title": "端侧调度库 pet_behavior 开发交付（PC 10 场景验证全过）", "detail": "常驻识别、Flash 缓存、BLE 断连补发、断电不丢封装进库", "outcome": "已发嵌入式联调", "status": "done", "ones_key": "IMU-74"},
                    {"id": "w1026-3", "title": "皮肤评估规则版 + AI 版流程打通，佛山 8 天数据初测吻合", "detail": "清理影棚/龙岗/佛山历史数据并验证连续性影响", "outcome": "预测趋势与兽医入档一致", "status": "done", "ones_key": "IMU-109"},
                ],
            },
        ],
    }


def get_plan() -> dict[str, Any]:
    if PLAN_PATH.exists():
        try:
            data = json.loads(PLAN_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("phases") and data.get("gantt") and data.get("weeks"):
                return data
        except Exception:
            pass
    plan = _default_plan()
    save_plan(plan)
    return plan


def save_plan(plan: dict[str, Any]) -> dict[str, Any]:
    PLAN_PATH.parent.mkdir(parents=True, exist_ok=True)
    plan["updated_at"] = int(time.time())
    tmp = PLAN_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, PLAN_PATH)
    return plan
