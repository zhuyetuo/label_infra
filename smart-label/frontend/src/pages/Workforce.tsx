import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Alert, Button, Card, Col, DatePicker, Progress, Row, Select, Space, Statistic, Table, Tag, Tooltip, Typography } from "antd";
import { useQuery } from "@tanstack/react-query";
import dayjs, { type Dayjs } from "dayjs";
import { getWorkforce, type EffDay, type EffUser, type EstimateRow, type LedgerRow, type UnassignedRow } from "@/api/dashboard";

/**
 * 人力管理：三张表回答三个问题。
 *   台账  某个项目什么时候分给了谁、做到哪了、几天做完
 *   效率  这个人确认一段抓挠要多久、判一条疑似要多久、每天多少动作，几个人并排比
 *   预估  按他实测的速度，剩下的活还要几小时——定的任务量是不是过大
 *
 * 每条耗时的算法见后端 workforce_service：相邻两次动作的间隔归到后一个动作的类别上，
 * 隔太久（离开了）不算。片段的"动手时间"是新加的字段，部署前的片段没有，
 * 所以刚上线时抓挠那一列会是空的，做几天就有了；疑似片段一直有记录，立刻能看。
 */

const fmtSec = (s: number | null | undefined) => {
  if (s == null) return "-";
  if (s < 60) return `${Math.round(s)} 秒`;
  return `${(s / 60).toFixed(1)} 分`;
};
/** 看皮肤照片评级花的有效工时：后端把它单独记成一个「项目」（皮肤照片评级） */
const PHOTO_PROJECT = "皮肤照片评级";
const photoSecOf = (d: { projects?: { project: string; work_seconds: number }[] }) =>
  (d.projects ?? []).find((p) => p.project === PHOTO_PROJECT)?.work_seconds ?? 0;
const APP_DELIVERY_PROJECT = "App 交付复核";
const appDeliverySecOf = (d: { projects?: { project: string; work_seconds: number }[] }) =>
  (d.projects ?? []).find((p) => p.project === APP_DELIVERY_PROJECT)?.work_seconds ?? 0;
const fmtHours = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} 小时` : `${Math.round(s / 60)} 分`);
const fmtTime = (v: string | null, f = "MM-DD HH:mm") => (v ? dayjs(v).format(f) : "-");
const FILTER_KEY = "workforce-range";
const STD_WORKDAY_HOURS = 8.0; // 上午 09:00-12:30 (3.5h) + 下午 14:00-18:30 (4.5h)，午休 12:30-14:00
const EARLIEST_DATE = "2026-07-01";

/** 2026 年中国法定节假日（休）与调休补班（班） */
const CN_HOLIDAYS_2026 = new Set([
  "2026-01-01", "2026-01-02", "2026-01-03",
  "2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23",
  "2026-04-04", "2026-04-05", "2026-04-06",
  "2026-05-01", "2026-05-02", "2026-05-03", "2026-05-04", "2026-05-05",
  "2026-06-19", "2026-06-20", "2026-06-21",
  "2026-09-25", "2026-09-26", "2026-09-27",
  "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07",
]);
const CN_WORKDAYS_OVERRIDE_2026 = new Set([
  "2026-01-04", "2026-02-14", "2026-02-28", "2026-05-09", "2026-09-20", "2026-10-10",
]);

const isWorkday = (d: Dayjs) => {
  const ds = d.format("YYYY-MM-DD");
  if (CN_WORKDAYS_OVERRIDE_2026.has(ds)) return true;
  if (CN_HOLIDAYS_2026.has(ds)) return false;
  const dow = d.day();
  return dow !== 0 && dow !== 6;
};

const countWorkdays = (startStr: string, endStr: string) => {
  let cur = dayjs(startStr);
  const end = dayjs(endStr);
  if (cur.isAfter(end)) return 0;
  let n = 0;
  while (!cur.isAfter(end)) {
    if (isWorkday(cur)) n += 1;
    cur = cur.add(1, "day");
  }
  return Math.max(n, 1);
};

export default function Workforce() {
  const [sp, setSp] = useSearchParams();
  const [range, setRange] = useState<[Dayjs, Dayjs]>(() => {
    const qFrom = sp.get("from");
    const qTo = sp.get("to");
    if (qFrom && qTo && dayjs(qFrom).isValid() && dayjs(qTo).isValid()) {
      return [dayjs(qFrom), dayjs(qTo)];
    }
    // 默认仅展示当日每个人的标注情况，简洁不拉长
    return [dayjs(), dayjs()];
  });
  const [selectedUser, setSelectedUser] = useState<string | null>(() => sp.get("user") || null);

  const applyRange = (next: [Dayjs, Dayjs]) => {
    setRange(next);
    const nextSp = new URLSearchParams(sp);
    nextSp.set("from", next[0].format("YYYY-MM-DD"));
    nextSp.set("to", next[1].format("YYYY-MM-DD"));
    setSp(nextSp, { replace: true });
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify([next[0].format("YYYY-MM-DD"), next[1].format("YYYY-MM-DD")]));
    } catch {
      // ignore
    }
  };
  const applyUser = (u: string | null) => {
    setSelectedUser(u);
    const nextSp = new URLSearchParams(sp);
    if (u) nextSp.set("user", u);
    else nextSp.delete("user");
    setSp(nextSp, { replace: true });
  };

  const from = range[0].format("YYYY-MM-DD");
  const to = range[1].format("YYYY-MM-DD");
  const isTodayOnly = from === dayjs().format("YYYY-MM-DD") && to === dayjs().format("YYYY-MM-DD");
  const { data, isLoading } = useQuery({ queryKey: ["workforce", from, to], queryFn: () => getWorkforce(from, to) });

  // 所有出现过的人（合并 efficiency 与 ledger，确保即使当天没动手也能选人查全部历史）
  const allUserNames = useMemo(() => {
    const set = new Set<string>();
    for (const u of data?.efficiency ?? []) set.add(u.user_name);
    for (const l of data?.ledger ?? []) set.add(l.user_name);
    if (selectedUser) set.add(selectedUser);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [data, selectedUser]);

  // 每人每天一行：把 efficiency 里各人的 days 摊平，日期倒序（最近的在上）
  type DayRow = EffDay & { user_id: number; user_name: string };
  const perDayAll = useMemo<DayRow[]>(
    () =>
      (data?.efficiency ?? [])
        .flatMap((u) => u.days.map((d) => ({ ...d, user_id: u.user_id, user_name: u.user_name })))
        .sort((a, b) => b.day.localeCompare(a.day) || a.user_name.localeCompare(b.user_name)),
    [data]
  );
  const perDay = useMemo<DayRow[]>(
    () => (selectedUser ? perDayAll.filter((r) => r.user_name === selectedUser) : perDayAll),
    [perDayAll, selectedUser]
  );

  // 绩效 / 续约评估汇总：按每个人在当前区间内的表现算（单人模式下自动用「该人最早记录日 ~ 截止日」算应出勤工作日）
  const personEvalList = useMemo(() => {
    const byUser = new Map<string, DayRow[]>();
    for (const r of perDay) {
      const arr = byUser.get(r.user_name) ?? [];
      arr.push(r);
      byUser.set(r.user_name, arr);
    }
    return [...byUser.entries()].map(([name, rows]) => {
      const sorted = [...rows].sort((a, b) => a.day.localeCompare(b.day));
      const firstDay = sorted[0].day;
      const lastDay = sorted[sorted.length - 1].day;
      const activeDays = sorted.length;
      // 区间工作日：若查单人且区间起点早于他最早记录日，从他最早记录日算起，不把入职前空日期算进去
      const effStart = from < firstDay ? firstDay : from;
      const effEnd = to > dayjs().format("YYYY-MM-DD") ? dayjs().format("YYYY-MM-DD") : to;
      const workdays = countWorkdays(effStart, effEnd);
      const totalSeg = rows.reduce((acc, r) => acc + r.segments, 0);
      const totalCand = rows.reduce((acc, r) => acc + r.cands, 0);
      const totalItems = totalSeg + totalCand;
      const totalSubmits = rows.reduce((acc, r) => acc + r.submits, 0);
      const totalChecked = rows.reduce(
        (acc, r) => acc + (r.projects ?? []).reduce((a, p) => a + (p.checked ?? 0), 0),
        0
      );
      const totalWorkSec = rows.reduce((acc, r) => acc + r.work_seconds, 0);
      const totalPhotoSec = rows.reduce((acc, r) => acc + photoSecOf(r), 0);
      const labelSec = Math.max(0, totalWorkSec - totalPhotoSec);
      const totalWorkHours = totalWorkSec / 3600;
      const avgItemsPerWorkday = totalItems / workdays;
      const avgItemsPerActiveDay = totalItems / Math.max(activeDays, 1);
      const avgHoursPerWorkday = totalWorkHours / workdays;
      const avgHoursPerActiveDay = totalWorkHours / Math.max(activeDays, 1);
      const saturationPct = (avgHoursPerWorkday / STD_WORKDAY_HOURS) * 100;
      const itemsPerHour = labelSec > 0 ? totalItems / (labelSec / 3600) : 0;
      return {
        name, firstDay, lastDay, effStart, effEnd, activeDays, workdays,
        totalSeg, totalCand, totalItems, totalSubmits, totalChecked,
        totalWorkSec, totalWorkHours,
        avgItemsPerWorkday, avgItemsPerActiveDay,
        avgHoursPerWorkday, avgHoursPerActiveDay, saturationPct, itemsPerHour,
      };
    }).sort((a, b) => b.totalItems - a.totalItems);
  }, [perDay, from, to]);
  const projectFilters = useMemo(
    () =>
      [...new Set(perDay.flatMap((r) => (r.projects ?? []).map((p) => p.project)))]
        .sort((a, b) => b.localeCompare(a))
        .map((n) => ({ text: n, value: n })),
    [perDay]
  );
  const userFilters = useMemo(
    () => [...new Set(perDay.map((r) => r.user_name))].map((n) => ({ text: n, value: n })),
    [perDay]
  );
  // 效率表：所有人出现过的类别做列，抓挠 / 疑似片段 / 提交任务排前面
  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const u of data?.efficiency ?? []) for (const c of u.categories) set.add(c.category);
    const front = ["抓挠", "疑似片段", "提交任务"].filter((c) => set.has(c));
    const rest = [...set].filter((c) => !front.includes(c)).sort();
    return [...front, ...rest];
  }, [data]);
  const catOf = (u: EffUser, c: string) => u.categories.find((x) => x.category === c);
  const estOf = useMemo(() => {
    const m = new Map<string, EstimateRow>();
    for (const e of data?.estimate ?? []) m.set(`${e.project_id}-${e.user_id}`, e);
    return m;
  }, [data]);
  const missingText = (m: string[]) => m.map((x) => ({ scratch: "抓挠", cand: "疑似", tasks: "任务" })[x]).join("/");
  const rates = data?.pool_rates ?? {};

  return (
    <div>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="每条耗时 = 相邻两次动作的间隔归到后一个动作的类别上，隔 10 分钟以上当离开不计，取中位数"
        description="片段的「动手时间」是新加的字段，部署之前确认过的片段没有，抓挠那一列要做几天才有数；疑似片段的判定时间一直有记录，立刻能看。"
      />

      <Card size="small" title="分配台账（启用中的项目）" style={{ marginBottom: 12 }}>
        <Table
          rowKey={(r) => `${r.project_id}-${r.user_id}`}
          size="small"
          loading={isLoading}
          dataSource={data?.ledger ?? []}
          pagination={{ pageSize: 15, showSizeChanger: false }}
          columns={[
            { title: "项目", dataIndex: "project_name", width: 130 },
            { title: "标注员", dataIndex: "user_name", width: 110 },
            {
              title: <Tooltip title="指派 / 批量导入时记的分配时间；灰色的是没记录、退回任务创建时间">分配时间</Tooltip>,
              dataIndex: "assigned_at",
              width: 120,
              render: (v: string | null, r: LedgerRow) => (
                <span style={{ color: r.assigned_logged ? undefined : "#888" }}>{fmtTime(v)}</span>
              ),
            },
            {
              title: "任务",
              width: 190,
              render: (_, r: LedgerRow) => (
                <Tooltip title={`已提交 ${r.tasks_submitted} / ${r.tasks_total}，审核通过 ${r.tasks_approved}`}>
                  <Progress
                    percent={r.tasks_total ? Math.round((r.tasks_submitted / r.tasks_total) * 100) : 0}
                    size="small"
                    format={() => `${r.tasks_submitted}/${r.tasks_total}`}
                  />
                </Tooltip>
              ),
            },
            {
              title: <Tooltip title="他名下任务里 AI 给的抓挠片段：还剩几段没人确认 / 总共几段。红 = 还有没确认的">抓挠待确认</Tooltip>,
              width: 110,
              render: (_, r: LedgerRow) =>
                r.scratch_total ? (
                  <Tooltip title={`还剩 ${r.scratch_pending} 段没确认，共 ${r.scratch_total} 段抓挠片段（已确认 ${r.scratch_total - r.scratch_pending}）`}>
                    <Tag color={r.scratch_pending ? "red" : "green"}>{r.scratch_pending} / {r.scratch_total}</Tag>
                  </Tooltip>
                ) : "-",
            },
            {
              title: <Tooltip title="他名下任务里的「疑似片段」候选：还剩几条没判 / 总共几条。判 = 确认成抓挠、排除、或标待定">疑似待判</Tooltip>,
              width: 110,
              render: (_, r: LedgerRow) =>
                r.cand_total ? (
                  <Tooltip title={`还剩 ${r.cand_pending} 条没判，共 ${r.cand_total} 条疑似片段（已判 ${r.cand_total - r.cand_pending}）`}>
                    <Tag color={r.cand_pending ? "magenta" : "green"}>{r.cand_pending} / {r.cand_total}</Tag>
                  </Tooltip>
                ) : "-",
            },
            { title: "第一次动手", dataIndex: "first_touch", width: 120, render: (v: string | null) => fmtTime(v) },
            { title: "最近动手", dataIndex: "last_touch", width: 120, render: (v: string | null) => fmtTime(v) },
            {
              title: <Tooltip title="按他自己实测的速度算剩下的还要多久（下面「预估」表的同一个数）">预计还要</Tooltip>,
              width: 150,
              render: (_, r: LedgerRow) => {
                if (r.done) return <Tag color="green">已完成</Tag>;
                const e = estOf.get(`${r.project_id}-${r.user_id}`);
                if (!e) return "-";
                return e.hours_left == null ? (
                  <Tooltip title={`还没有 ${missingText(e.missing)} 的实测速度`}><span style={{ color: "#888" }}>数据不够</span></Tooltip>
                ) : (
                  <b>{e.hours_left} 小时 ≈ {e.days_left} 天</b>
                );
              },
            },
            {
              title: <Tooltip title="任务全交、抓挠全确认、疑似全判完才算完成；还没完成的显示到现在用了几天">用了几天</Tooltip>,
              width: 110,
              sorter: (a: LedgerRow, b: LedgerRow) => (a.days_used ?? 0) - (b.days_used ?? 0),
              render: (_, r: LedgerRow) =>
                r.days_used == null ? "-" : r.done ? (
                  <Tag color="green">{r.days_used} 天完成</Tag>
                ) : (
                  <span>{r.days_used} 天（进行中）</span>
                ),
            },
          ]}
        />
      </Card>

      <Card
        size="small"
        title="待分配的工作量（还没指派给人的任务）"
        extra={
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            按全员中位速度算：抓挠 {fmtSec(rates["抓挠"])} / 段 · 疑似 {fmtSec(rates["疑似片段"])} / 条 · 每任务 {fmtSec(rates["提交任务"])}。分配前先看这里定给谁、给多少
          </Typography.Text>
        }
        style={{ marginBottom: 12 }}
      >
        <Table
          rowKey="project_id"
          size="small"
          loading={isLoading}
          dataSource={data?.unassigned ?? []}
          pagination={{ pageSize: 10, showSizeChanger: false }}
          columns={[
            { title: "项目", dataIndex: "project_name", width: 130 },
            { title: "未分配任务", dataIndex: "tasks_left", width: 100 },
            {
              title: "抓挠片段（待确认 / 总）",
              width: 160,
              render: (_, r: UnassignedRow) => (r.scratch_total ? `${r.scratch_pending} / ${r.scratch_total}` : "-"),
            },
            {
              title: "疑似片段（待判 / 总）",
              width: 160,
              render: (_, r: UnassignedRow) => (r.cand_total ? `${r.cand_pending} / ${r.cand_total}` : "-"),
            },
            {
              title: "预计工作量",
              width: 170,
              sorter: (a: UnassignedRow, b: UnassignedRow) => (a.hours_left ?? -1) - (b.hours_left ?? -1),
              render: (_, r: UnassignedRow) =>
                r.hours_left == null ? (
                  <Tooltip title={`全员都还没有 ${missingText(r.missing)} 的实测速度`}><span style={{ color: "#888" }}>数据不够</span></Tooltip>
                ) : (
                  <b>{r.hours_left} 小时 ≈ {r.days_left} 天</b>
                ),
            },
          ]}
        />
      </Card>

      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap align="center" size={8}>
          <Typography.Text strong>效率与出勤筛选：</Typography.Text>
          <Space.Compact size="small">
            <Button
              type={isTodayOnly ? "primary" : "default"}
              onClick={() => applyRange([dayjs(), dayjs()])}
            >
              今日
            </Button>
            <Button
              type={from === dayjs().subtract(6, "day").format("YYYY-MM-DD") && to === dayjs().format("YYYY-MM-DD") ? "primary" : "default"}
              onClick={() => applyRange([dayjs().subtract(6, "day"), dayjs()])}
            >
              近 7 天
            </Button>
            <Button
              type={from === dayjs().subtract(29, "day").format("YYYY-MM-DD") && to === dayjs().format("YYYY-MM-DD") ? "primary" : "default"}
              onClick={() => applyRange([dayjs().subtract(29, "day"), dayjs()])}
            >
              近 30 天
            </Button>
            <Button
              type={from === EARLIEST_DATE && to === dayjs().format("YYYY-MM-DD") ? "primary" : "default"}
              onClick={() => applyRange([dayjs(EARLIEST_DATE), dayjs()])}
            >
              全部历史（最早至今）
            </Button>
          </Space.Compact>
          <DatePicker.RangePicker
            size="small"
            value={range}
            allowClear={false}
            onChange={(v) => {
              if (!v || !v[0] || !v[1]) return;
              applyRange([v[0], v[1]]);
            }}
          />
          <Select
            size="small"
            allowClear
            showSearch
            placeholder="筛选某位标注员（续约/绩效评估）"
            style={{ width: 230 }}
            value={selectedUser}
            onChange={(v) => applyUser(v ?? null)}
            options={allUserNames.map((n) => ({ label: n, value: n }))}
          />
          {selectedUser && from !== EARLIEST_DATE && (
            <Button
              size="small"
              type="primary"
              ghost
              onClick={() => applyRange([dayjs(EARLIEST_DATE), dayjs()])}
            >
              看 {selectedUser} 全部历史（最早至今）
            </Button>
          )}
          {selectedUser && (
            <Button size="small" onClick={() => applyUser(null)}>
              看全部人
            </Button>
          )}
        </Space>
      </Card>

      {/* 单人续约 / 绩效评估汇总卡（选定某人时展示） */}
      {selectedUser && personEvalList.length === 1 && (() => {
        const ev = personEvalList[0];
        return (
          <Card
            size="small"
            style={{ marginBottom: 12, borderColor: "#1668dc" }}
            title={
              <Space>
                <span>📊 {ev.name} · 绩效与续约评估汇总</span>
                <Tag color="blue">{ev.effStart} ~ {ev.effEnd}</Tag>
                <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
                  标准工作日：09:00–12:30 & 14:00–18:30（8.0 小时/天，已剔除周末与法定节假日）
                </Typography.Text>
              </Space>
            }
          >
            <Row gutter={[12, 12]}>
              <Col xs={12} sm={8} md={4}>
                <Statistic
                  title="累计标注总条数"
                  value={ev.totalItems}
                  suffix="条"
                  valueStyle={{ color: "#1677ff", fontSize: 22 }}
                />
                <div style={{ fontSize: 11, color: "#888" }}>
                  片段 {ev.totalSeg} · 疑似 {ev.totalCand}{ev.totalChecked ? ` · 核对 ${ev.totalChecked}` : ""}
                </div>
              </Col>
              <Col xs={12} sm={8} md={4}>
                <Statistic
                  title={<Tooltip title="累计标注总条数 ÷ 区间应出勤工作日（剔除周末及节假日），真实反映请假/缺勤后的综合日均产出">工作日日均标注</Tooltip>}
                  value={Math.round(ev.avgItemsPerWorkday)}
                  suffix="条/天"
                  valueStyle={{ color: "#52c41a", fontSize: 22 }}
                />
                <div style={{ fontSize: 11, color: "#888" }}>
                  实出勤日均 {Math.round(ev.avgItemsPerActiveDay)} 条/天
                </div>
              </Col>
              <Col xs={12} sm={8} md={4}>
                <Statistic
                  title="累计有效工时"
                  value={Number(ev.totalWorkHours.toFixed(1))}
                  suffix="小时"
                  valueStyle={{ fontSize: 22 }}
                />
                <div style={{ fontSize: 11, color: "#888" }}>
                  工作日日均 {ev.avgHoursPerWorkday.toFixed(1)}h · 实出勤日均 {ev.avgHoursPerActiveDay.toFixed(1)}h
                </div>
              </Col>
              <Col xs={12} sm={8} md={4}>
                <Statistic
                  title={<Tooltip title="工作日日均有效工时 ÷ 8.0 小时标准工时（有效工时已扣除离开超过 10 分钟的间隙）">8h 工时饱和度</Tooltip>}
                  value={Number(ev.saturationPct.toFixed(1))}
                  suffix="%"
                  valueStyle={{ color: ev.saturationPct >= 60 ? "#52c41a" : ev.saturationPct >= 35 ? "#faad14" : "#ff4d4f", fontSize: 22 }}
                />
                <div style={{ fontSize: 11, color: "#888" }}>
                  按每日 8.0h 标准核算
                </div>
              </Col>
              <Col xs={12} sm={8} md={4}>
                <Statistic
                  title="平均每小时效率"
                  value={Math.round(ev.itemsPerHour)}
                  suffix="条/小时"
                  valueStyle={{ fontSize: 22 }}
                />
                <div style={{ fontSize: 11, color: "#888" }}>
                  累计交任务 {ev.totalSubmits} 个
                </div>
              </Col>
              <Col xs={12} sm={8} md={4}>
                <Statistic
                  title={<Tooltip title="有标注记录的天数 / 该人最早记录日至截止日之间的应出勤工作日（已剔除周末和法定节假日）">出勤 / 应出勤工作日</Tooltip>}
                  value={`${ev.activeDays} / ${ev.workdays}`}
                  suffix="天"
                  valueStyle={{ fontSize: 22 }}
                />
                <div style={{ fontSize: 11, color: "#888" }}>
                  首次 {ev.firstDay} · 最近 {ev.lastDay}
                </div>
              </Col>
            </Row>
          </Card>
        );
      })()}

      {/* 多人多日区间时，展示各人累计绩效对比小表（点击姓名一键看个人完整历史） */}
      {!selectedUser && !isTodayOnly && personEvalList.length > 0 && (
        <Card
          size="small"
          style={{ marginBottom: 12 }}
          title={
            <Space>
              <span>📊 区间个人累计汇总（{from} ~ {to}，点击姓名看个人续约评估）</span>
              <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
                标准工作日 8.0h/天（09:00–12:30 & 14:00–18:30，已剔除周末及法定节假日）
              </Typography.Text>
            </Space>
          }
        >
          <Table
            rowKey="name"
            size="small"
            pagination={false}
            dataSource={personEvalList}
            columns={[
              {
                title: "标注员",
                dataIndex: "name",
                width: 120,
                render: (n: string) => (
                  <Button type="link" size="small" style={{ padding: 0 }} onClick={() => applyUser(n)}>
                    {n}
                  </Button>
                ),
              },
              {
                title: "出勤 / 工作日",
                width: 120,
                render: (_, r) => <span><b>{r.activeDays}</b> / {r.workdays} 天</span>,
              },
              {
                title: "累计标注条数",
                dataIndex: "totalItems",
                width: 150,
                sorter: (a, b) => a.totalItems - b.totalItems,
                render: (n: number, r) => (
                  <span>
                    <b>{n}</b> <span style={{ color: "#888", fontSize: 11 }}>({r.totalSeg}段+{r.totalCand}疑)</span>
                  </span>
                ),
              },
              {
                title: <Tooltip title="累计标注条数 ÷ 应出勤工作日（剔除周末/节假日）">工作日日均</Tooltip>,
                dataIndex: "avgItemsPerWorkday",
                width: 120,
                sorter: (a, b) => a.avgItemsPerWorkday - b.avgItemsPerWorkday,
                render: (v: number) => <b>{Math.round(v)} 条/天</b>,
              },
              {
                title: "实出勤日均",
                dataIndex: "avgItemsPerActiveDay",
                width: 110,
                render: (v: number) => `${Math.round(v)} 条/天`,
              },
              {
                title: "累计有效工时",
                dataIndex: "totalWorkHours",
                width: 120,
                sorter: (a, b) => a.totalWorkHours - b.totalWorkHours,
                render: (v: number) => <b>{v.toFixed(1)} 小时</b>,
              },
              {
                title: <Tooltip title="工作日日均有效工时 ÷ 8.0h">8h 饱和度</Tooltip>,
                dataIndex: "saturationPct",
                width: 110,
                sorter: (a, b) => a.saturationPct - b.saturationPct,
                render: (v: number) => (
                  <Tag color={v >= 60 ? "green" : v >= 35 ? "orange" : "red"}>{v.toFixed(1)}%</Tag>
                ),
              },
              {
                title: "平均时效",
                dataIndex: "itemsPerHour",
                width: 100,
                sorter: (a, b) => a.itemsPerHour - b.itemsPerHour,
                render: (v: number) => `${Math.round(v)} 条/h`,
              },
              {
                title: "记录周期",
                width: 170,
                render: (_, r) => <span style={{ color: "#888", fontSize: 12 }}>{r.firstDay} ~ {r.lastDay}</span>,
              },
            ]}
          />
        </Card>
      )}

      <Card
        size="small"
        title={
          <Tooltip title="有效工时 = 相邻两次动作的间隔累加，隔了 10 分钟以上当作离开不算；所以它比「第一次~最后一次」短，差的就是中间离开的时间。确认片段 = 这天确认 / 改 / 新加的片段（同一段只算一次）">
            每人每天：工作时长、确认了多少
          </Tooltip>
        }
        style={{ marginBottom: 12 }}
      >
        <Table
          rowKey={(r) => `${r.user_id}-${r.day}`}
          size="small"
          loading={isLoading}
          dataSource={perDay}
          pagination={perDay.length > 30 ? { pageSize: 30, showSizeChanger: false } : false}
          columns={[
            { title: "日期", dataIndex: "day", width: 110, sorter: (a: DayRow, b: DayRow) => a.day.localeCompare(b.day), defaultSortOrder: "descend" as const },
            {
              title: "标注员",
              dataIndex: "user_name",
              width: 115,
              filters: userFilters,
              onFilter: (v, r: DayRow) => r.user_name === v,
              render: (n: string) => (
                <Button type="link" size="small" style={{ padding: 0 }} onClick={() => applyUser(selectedUser === n ? null : n)}>
                  {n}
                </Button>
              ),
            },
            {
              title: <Tooltip title="有效工时及占每日 8.0h 标准工时的比例">有效工时 / 8h</Tooltip>,
              dataIndex: "work_seconds",
              width: 115,
              sorter: (a: DayRow, b: DayRow) => a.work_seconds - b.work_seconds,
              render: (sec: number) => {
                const pct = ((sec / 3600) / STD_WORKDAY_HOURS) * 100;
                return (
                  <div style={{ lineHeight: 1.3 }}>
                    <b>{fmtHours(sec)}</b>
                    <div style={{ fontSize: 11, color: pct >= 60 ? "#52c41a" : pct >= 35 ? "#faad14" : "#888" }}>
                      {pct.toFixed(0)}% / 8h
                    </div>
                  </div>
                );
              },
            },
            {
              title: "第一次 ~ 最后一次",
              width: 140,
              render: (_, r: DayRow) => (r.first ? `${r.first} ~ ${r.last}` : "-"),
            },
            {
              title: "确认片段",
              dataIndex: "segments",
              width: 100,
              sorter: (a: DayRow, b: DayRow) => a.segments - b.segments,
              render: (n: number, r: DayRow) => (
                <Tooltip
                  title={Object.entries(r.categories)
                    .map(([k, v]) => `${k} ${v}`)
                    .join("，") || "没有"}
                >
                  <b>{n}</b>
                </Tooltip>
              ),
            },
            { title: "判疑似", dataIndex: "cands", width: 80, sorter: (a: DayRow, b: DayRow) => a.cands - b.cands },
            { title: "交任务", dataIndex: "submits", width: 80 },
            {
              title: <Tooltip title="看皮肤照片评级：评了几只狗（一只狗一天算一次）；括号里是标了拍摄问题的照片张数">看图评级</Tooltip>,
              width: 90,
              sorter: (a: DayRow, b: DayRow) => (a.photo_ratings ?? 0) - (b.photo_ratings ?? 0),
              render: (_, r: DayRow) => (r.photo_ratings || r.photo_flags ? (
                <span><b>{r.photo_ratings ?? 0}</b>{r.photo_flags ? <span style={{ color: "#888" }}>（标 {r.photo_flags}）</span> : null}</span>
              ) : <span style={{ color: "#888" }}>-</span>),
            },
            {
              title: <Tooltip title="看皮肤照片评级花的有效工时（已经算在左边「有效工时」里，这里单独拎出来）">看图工时</Tooltip>,
              width: 90,
              sorter: (a: DayRow, b: DayRow) => photoSecOf(a) - photoSecOf(b),
              render: (_, r: DayRow) => (photoSecOf(r) ? <b>{fmtHours(photoSecOf(r))}</b> : <span style={{ color: "#888" }}>-</span>),
            },
            {
              title: <Tooltip title="App 数据交付页人工复核的片段条数（抓挠 / 非抓挠 / 不确定）">交付复核</Tooltip>,
              width: 90,
              sorter: (a: DayRow, b: DayRow) => (a.app_reviews ?? 0) - (b.app_reviews ?? 0),
              render: (_, r: DayRow) => (r.app_reviews ? <b>{r.app_reviews}</b> : <span style={{ color: "#888" }}>-</span>),
            },
            {
              title: <Tooltip title="App 交付人工复核花的有效工时（已计入左边「有效工时」，间隔超过 10 分钟不计）">复核工时</Tooltip>,
              width: 90,
              sorter: (a: DayRow, b: DayRow) => appDeliverySecOf(a) - appDeliverySecOf(b),
              render: (_, r: DayRow) => (appDeliverySecOf(r) ? <b>{fmtHours(appDeliverySecOf(r))}</b> : <span style={{ color: "#888" }}>-</span>),
            },
            { title: "动过的任务", dataIndex: "tasks", width: 90 },
            {
              title: <Tooltip title="（确认片段 + 判疑似）÷ 有效工时（不含看图评级的时间）">每小时确认</Tooltip>,
              width: 100,
              // 分母去掉看图评级的时间：那段时间没在确认片段，算进去会把标注速度拉低
              render: (_, r: DayRow) => {
                const s = r.work_seconds - photoSecOf(r) - appDeliverySecOf(r);
                return s > 0 ? ((r.segments + r.cands) / (s / 3600)).toFixed(0) : "-";
              },
            },
            {
              title: <Tooltip title="明确区分：测试集核对（紫）/ 训练集抽检（青）/ 普通项目标注（蓝）/ 看图评级（金）。悬停看动了几个任务">动了哪些工作（测试集 / 训练集 / 项目）</Tooltip>,
              width: 400,
              filters: [
                { text: "仅测试集", value: "__kind:test_set" },
                { text: "仅训练集", value: "__kind:train_set" },
                { text: "仅交付复核", value: "__kind:app_delivery" },
                { text: "仅普通项目", value: "__kind:project" },
                ...projectFilters,
              ],
              onFilter: (v, r: DayRow) => {
                const sv = String(v);
                if (sv.startsWith("__kind:")) {
                  const want = sv.slice(7);
                  return (r.projects ?? []).some((p) => (p.kind ?? "project") === want);
                }
                return (r.projects ?? []).some((p) => p.project === v);
              },
              render: (_, r: DayRow) => (
                <Space direction="vertical" size={3}>
                  {(r.projects ?? []).map((p) => {
                    const kind = p.kind ?? (p.app_reviews ? "app_delivery" : p.photo_ratings || p.photo_flags ? "photo" : "project");
                    const badge = kind === "test_set"
                      ? { color: "purple", label: "测试集" }
                      : kind === "train_set"
                        ? { color: "cyan", label: "训练集" }
                        : kind === "photo"
                          ? { color: "gold", label: "看图" }
                          : kind === "app_delivery"
                            ? { color: "geekblue", label: "交付复核" }
                          : { color: "blue", label: "项目" };
                    return (
                      <Tooltip key={`${kind}:${p.project}`} title={`[${badge.label}] ${p.project}${p.tasks ? `：动了 ${p.tasks} 个任务` : ""}`}>
                        <span style={{ whiteSpace: "nowrap" }}>
                          <Tag color={badge.color} style={{ marginInlineEnd: 4, fontSize: 11, padding: "0 5px" }}>
                            {badge.label}
                          </Tag>
                          <span style={{ color: "#e6edf3", marginRight: 6 }}>{p.project}</span>
                          {p.work_seconds > 0 && <b>{fmtHours(p.work_seconds)}</b>}
                          <span style={{ color: "#888" }}>
                            {" "}
                            {kind === "photo"
                              ? `· 评级 ${p.photo_ratings ?? 0} 只${p.photo_flags ? ` · 标拍摄问题 ${p.photo_flags} 张` : ""}`
                              : kind === "app_delivery"
                                ? `· 复核 ${p.app_reviews ?? 0} 条`
                                : kind === "train_set"
                                ? `· 抽检 ${p.checked ?? 0} 段`
                                : <>
                                    {p.checked ? `· 核对 ${p.checked} 段 ` : ""}
                                    {p.segments || p.cands ? `· 片段 ${p.segments} · 疑似 ${p.cands}` : ""}
                                    {p.submits ? ` · 交 ${p.submits}` : ""}
                                  </>}
                          </span>
                        </span>
                      </Tooltip>
                    );
                  })}
                </Space>
              ),
            },
            {
              title: "片段按类别",
              render: (_, r: DayRow) => (
                <Space size={2} wrap>
                  {Object.entries(r.categories).map(([k, v]) => (
                    <Tag key={k} style={{ marginInlineEnd: 0 }}>
                      {k} {v}
                    </Tag>
                  ))}
                </Space>
              ),
            },
          ]}
          summary={(rows) => {
            const sum = (k: "work_seconds" | "segments" | "cands" | "submits") => rows.reduce((n, r) => n + r[k], 0);
            return rows.length > 1 ? (
              <Table.Summary.Row>
                <Table.Summary.Cell index={0} colSpan={2}>
                  <b>合计（这一页）</b>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={2}>
                  <b>{fmtHours(sum("work_seconds"))}</b>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={3} />
                <Table.Summary.Cell index={4}>
                  <b>{sum("segments")}</b>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={5}>
                  <b>{sum("cands")}</b>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={6}>
                  <b>{sum("submits")}</b>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={7}>
                  <b>{rows.reduce((n, r) => n + (r.photo_ratings ?? 0), 0)}</b>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={8}>
                  <b>{fmtHours(rows.reduce((n, r) => n + photoSecOf(r), 0))}</b>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={9} colSpan={4} />
              </Table.Summary.Row>
            ) : null;
          }}
        />
      </Card>

      <Card size="small" title="效率：每条中位耗时（括号里是动作数）" style={{ marginBottom: 12 }}>
        <Table
          rowKey="user_id"
          size="small"
          loading={isLoading}
          dataSource={data?.efficiency ?? []}
          pagination={false}
          scroll={{ x: true }}
          columns={[
            { title: "标注员", dataIndex: "user_name", width: 110, fixed: "left" as const },
            {
              title: <Tooltip title="这段日期里的动作总数（确认/改/新加片段、判候选、提交）">动作数</Tooltip>,
              dataIndex: "total_actions", width: 80,
            },
            {
              title: <Tooltip title="动作之间的间隔累加（超过 10 分钟的不算），约等于真正在标注的时间">有效工时</Tooltip>,
              dataIndex: "total_work_seconds", width: 100, render: (s: number) => fmtHours(s),
            },
            {
              title: <Tooltip title="其中看皮肤照片评级的有效工时 · 评了几只狗">看图工时</Tooltip>,
              width: 120,
              render: (_, u: EffUser) => {
                const sec = u.days.reduce((n, d) => n + photoSecOf(d), 0);
                const n = u.days.reduce((k, d) => k + (d.photo_ratings ?? 0), 0);
                return sec || n ? <span>{fmtHours(sec)} · {n} 只</span> : <span style={{ color: "#555" }}>·</span>;
              },
            },
            {
              title: "每小时动作",
              width: 100,
              render: (_, u: EffUser) => (u.total_work_seconds ? (u.total_actions / (u.total_work_seconds / 3600)).toFixed(0) : "-"),
            },
            ...categories.map((c) => ({
              title: c,
              width: 110,
              render: (_: unknown, u: EffUser) => {
                const x = catOf(u, c);
                if (!x) return <span style={{ color: "#555" }}>·</span>;
                return (
                  <Tooltip title={`${x.n} 个动作，其中 ${x.n_timed} 个有前一个动作可以算间隔；平均 ${fmtSec(x.mean_seconds)}`}>
                    <span>
                      <b>{fmtSec(x.median_seconds)}</b> <span style={{ color: "#888" }}>({x.n})</span>
                    </span>
                  </Tooltip>
                );
              },
            })),
          ]}
          expandable={{
            expandedRowRender: (u: EffUser) => (
              <Table
                size="small"
                rowKey="day"
                pagination={false}
                dataSource={u.days}
                columns={[
                  { title: "日期", dataIndex: "day", width: 120 },
                  { title: "动作数", dataIndex: "actions", width: 100 },
                  { title: "有效工时", dataIndex: "work_seconds", width: 120, render: (s: number) => fmtHours(s) },
                  {
                    title: "每小时动作",
                    render: (_, d: { actions: number; work_seconds: number }) =>
                      d.work_seconds ? (d.actions / (d.work_seconds / 3600)).toFixed(0) : "-",
                  },
                ]}
              />
            ),
          }}
        />
      </Card>

      <Card size="small" title="预估：按各自实测速度，剩下的还要多久（每天按 6 小时有效标注折算）">
        <Table
          rowKey={(r) => `${r.project_id}-${r.user_id}`}
          size="small"
          loading={isLoading}
          dataSource={data?.estimate ?? []}
          pagination={false}
          columns={[
            { title: "项目", dataIndex: "project_name", width: 130 },
            { title: "标注员", dataIndex: "user_name", width: 110 },
            {
              title: "还剩",
              render: (_, r: EstimateRow) => (
                <Space size={4} wrap>
                  <Tag color="orange">未交任务 {r.tasks_left}</Tag>
                  <Tag color="red">抓挠待确认 {r.scratch_pending}</Tag>
                  <Tag color="magenta">疑似待判 {r.cand_pending}</Tag>
                </Space>
              ),
            },
            {
              title: <Tooltip title="用的这个人自己的实测速度；带 * 的是他这一类还没测够（不足 5 条），用的全员中位数">按什么速度算</Tooltip>,
              render: (_, r: EstimateRow) => (
                <span style={{ color: "#aaa", fontSize: 12 }}>
                  抓挠 {fmtSec(r.sec_per_scratch)}{r.using_pool.scratch ? "*" : ""} / 条 · 疑似 {fmtSec(r.sec_per_cand)}{r.using_pool.cand ? "*" : ""} / 条 · 任务 {fmtSec(r.sec_per_task)}{r.using_pool.tasks ? "*" : ""} / 个
                </span>
              ),
            },
            {
              title: "预计还要",
              width: 170,
              sorter: (a: EstimateRow, b: EstimateRow) => (a.hours_left ?? -1) - (b.hours_left ?? -1),
              render: (_, r: EstimateRow) =>
                r.hours_left == null ? (
                  <Tooltip title={`还没有 ${r.missing.map((m) => ({ scratch: "抓挠", cand: "疑似", tasks: "任务" })[m]).join("/")} 的实测速度，算不出来`}>
                    <span style={{ color: "#888" }}>数据不够</span>
                  </Tooltip>
                ) : (
                  <b>{r.hours_left} 小时 ≈ {r.days_left} 天</b>
                ),
            },
          ]}
        />
      </Card>
    </div>
  );
}
