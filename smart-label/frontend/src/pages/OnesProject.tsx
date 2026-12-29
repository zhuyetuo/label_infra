import { useSearchParams } from "react-router-dom";
import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Col,
  Divider,
  Drawer,
  Form,
  Input,
  List,
  Modal,
  Popconfirm,
  Progress,
  Row,
  Segmented,
  Select,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import {
  ApartmentOutlined,
  CalendarOutlined,
  CheckCircleFilled,
  ClockCircleOutlined,
  DeleteOutlined,
  ExclamationCircleOutlined,
  ExportOutlined,
  FlagOutlined,
  PlusOutlined,
  ProjectOutlined,
  ReloadOutlined,
  SendOutlined,
  SyncOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import request from "@/utils/request";

const { Text, Title, Paragraph } = Typography;

interface RefObj {
  id: string;
  name: string;
  category?: string;
}

interface OnesIssue {
  id: string;
  display_id: string;
  number: number;
  title: string;
  issue_type: RefObj;
  status: RefObj;
  priority: RefObj;
  assignee: RefObj;
  creator: RefObj;
  sprint: RefObj;
  parent?: RefObj;
  due_date: string;
  create_time: number;
  sub_count: number;
  sub_done: number;
  web_url: string;
  children?: OnesIssue[];
}

interface OnesOverview {
  synced_at: number;
  team_id: string;
  project: {
    id: string;
    name: string;
    key: string;
    owner: RefObj;
    status: RefObj;
    web_url: string;
  };
  stats: {
    total: number;
    todo: number;
    in_progress: number;
    done: number;
    progress_pct: number;
  };
  issue_types: Array<{ id: string; name: string; isSub: boolean }>;
  members: RefObj[];
  sprints: RefObj[];
  issues: OnesIssue[];
}

interface OnesIssueDetail {
  id: string;
  display_id: string;
  title: string;
  description: string;
  status: RefObj;
  priority: RefObj;
  issue_type: RefObj;
  assignee: RefObj;
  creator: RefObj;
  sprint: RefObj;
  due_date: string;
  create_time: number;
  web_url: string;
  workflows: Array<{ id: string; name: string; target_status: string }>;
  comments: Array<{ id: string; text: string; owner: RefObj; create_time: number }>;
}

interface PhaseDeliverable {
  title: string;
  status: "done" | "in_progress" | "pending";
  evidence: string;
  ones_key?: string;
}

interface ProjectPhase {
  id: string;
  name: string;
  period: string;
  status: "done" | "in_progress" | "pending";
  progress: number;
  goal: string;
  deliverables: PhaseDeliverable[];
}

interface GanttItem {
  id: string;
  track: string;
  title: string;
  start: string;
  end: string;
  progress: number;
  status: "done" | "in_progress" | "pending" | "risk";
  owner: string;
  deliverable: string;
  ones_key?: string;
}

interface WeekGoalItem {
  id: string;
  title: string;
  detail: string;
  outcome: string;
  status: "done" | "in_progress" | "todo" | "blocked";
  ones_key?: string;
}

interface WeekPlan {
  id: string;
  label: string;
  month?: string;
  tag: string;
  summary: string;
  items: WeekGoalItem[];
}

interface ProjectPlan {
  updated_at: number;
  timeline_start: string;
  timeline_end: string;
  phases: ProjectPhase[];
  gantt: GanttItem[];
  weeks: WeekPlan[];
}

function fmtOnesTime(ts: number): string {
  if (!ts) return "-";
  const ms = ts > 1e14 ? Math.floor(ts / 1000) : ts > 1e11 ? ts : ts * 1000;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function statusColor(cat?: string): string {
  if (cat === "done") return "green";
  if (cat === "in_progress") return "blue";
  return "default";
}

function typeColor(name?: string): string {
  if (!name) return "default";
  if (name.includes("需求")) return "blue";
  if (name.includes("缺陷")) return "red";
  if (name.includes("任务") && !name.includes("子")) return "cyan";
  if (name.includes("风险")) return "orange";
  if (name.includes("发布")) return "purple";
  return "default";
}

function priorityColor(name?: string): string {
  if (!name) return "default";
  if (name.includes("最高") || name.includes("紧急")) return "red";
  if (name.includes("高")) return "orange";
  if (name.includes("普通") || name.includes("中")) return "blue";
  return "default";
}

function ganttBarColor(status: GanttItem["status"]): { bg: string; fill: string; border: string } {
  if (status === "done") {
    return { bg: "rgba(82, 196, 26, 0.22)", fill: "#52c41a", border: "rgba(82, 196, 26, 0.6)" };
  }
  if (status === "in_progress") {
    return { bg: "rgba(22, 119, 255, 0.22)", fill: "#1677ff", border: "rgba(22, 119, 255, 0.65)" };
  }
  if (status === "risk") {
    return { bg: "rgba(250, 140, 22, 0.22)", fill: "#fa8c16", border: "rgba(250, 140, 22, 0.7)" };
  }
  return { bg: "rgba(255, 255, 255, 0.08)", fill: "#666", border: "rgba(255, 255, 255, 0.25)" };
}

function parseDateMs(s: string): number {
  const t = Date.parse(s);
  return Number.isNaN(t) ? Date.now() : t;
}

function getMonthHeaders(startStr: string, endStr: string): Array<{ label: string; startPct: number; widthPct: number }> {
  const startMs = parseDateMs(startStr);
  const endMs = parseDateMs(endStr);
  const total = Math.max(1, endMs - startMs);
  const s = new Date(startMs);
  const e = new Date(endMs);
  const months: Array<{ label: string; startPct: number; widthPct: number }> = [];
  let y = s.getFullYear();
  let m = s.getMonth();
  while (y < e.getFullYear() || (y === e.getFullYear() && m <= e.getMonth())) {
    const mStart = Math.max(startMs, new Date(y, m, 1).getTime());
    const mEnd = Math.min(endMs, new Date(y, m + 1, 1).getTime());
    months.push({
      label: `${y}-${String(m + 1).padStart(2, "0")}`,
      startPct: ((mStart - startMs) / total) * 100,
      widthPct: Math.max(0, ((mEnd - mStart) / total) * 100),
    });
    m += 1;
    if (m >= 12) {
      m = 0;
      y += 1;
    }
  }
  return months;
}

export default function OnesProject() {
  const [onesParams, setOnesParams] = useSearchParams();
  const [activeTab, setActiveTabState] = useState<string>(() => onesParams.get("tab") || "roadmap");
  const setActiveTab = (k: string) => {
    setActiveTabState(k);
    setOnesParams(k && k !== "roadmap" ? { tab: k } : {}, { replace: true });
  };
  const [data, setData] = useState<OnesOverview | null>(null);
  const [plan, setPlan] = useState<ProjectPlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [planSaving, setPlanSaving] = useState(false);
  const [errMsg, setErrMsg] = useState("");

  // Weekly view state
  const [selectedWeekId, setSelectedWeekId] = useState<string>("w-2026-11-30");
  const [weekMonthFilter, setWeekMonthFilter] = useState<string>("all");
  const [weekDisplayMode, setWeekDisplayMode] = useState<"detail" | "timeline">("detail");
  const [addGoalOpen, setAddGoalOpen] = useState(false);
  const [addGoalForm] = Form.useForm();
  const [addGanttOpen, setAddGanttOpen] = useState(false);
  const [addGanttForm] = Form.useForm();

  // ONES Filters & view mode
  const [viewMode, setViewMode] = useState<"tree" | "flat">("tree");
  const [expandedRowKeys, setExpandedRowKeys] = useState<string[]>([]);
  const [kw, setKw] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [catFilter, setCatFilter] = useState<string>("all");
  const [assigneeFilter, setAssigneeFilter] = useState<string>("all");
  const [sprintFilter, setSprintFilter] = useState<string>("all");

  // Detail drawer
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<OnesIssueDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [commentText, setCommentText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Create ONES issue modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm] = Form.useForm();

  const loadOverview = async (refresh = false) => {
    setLoading(true);
    setErrMsg("");
    try {
      const resp = await request.get<unknown, OnesOverview>(`/ones/overview${refresh ? "?refresh=true" : ""}`);
      setData(resp);
    } catch (e) {
      setErrMsg(String(e));
    } finally {
      setLoading(false);
    }
  };

  const loadPlan = async () => {
    try {
      const resp = await request.get<unknown, ProjectPlan>("/ones/plan");
      setPlan(resp);
      const curWeek = resp.weeks?.find((w) => w.tag === "本周") || resp.weeks?.[0];
      if (curWeek) setSelectedWeekId((prev) => (resp.weeks.some((w) => w.id === prev) ? prev : curWeek.id));
    } catch (e) {
      message.error(`加载项目计划失败：${String(e)}`);
    }
  };

  const persistPlan = async (next: ProjectPlan, okText = "已保存") => {
    setPlanSaving(true);
    setPlan(next);
    try {
      const saved = await request.put<unknown, ProjectPlan>("/ones/plan", {
        timeline_start: next.timeline_start,
        timeline_end: next.timeline_end,
        phases: next.phases,
        gantt: next.gantt,
        weeks: next.weeks,
      });
      setPlan(saved);
      message.success(okText);
    } catch (e) {
      message.error(`保存失败：${String(e)}`);
    } finally {
      setPlanSaving(false);
    }
  };

  const loadDetail = async (issueId: string) => {
    setActiveId(issueId);
    setDetailLoading(true);
    try {
      const resp = await request.get<unknown, OnesIssueDetail>(`/ones/issues/${encodeURIComponent(issueId)}`);
      setDetail(resp);
      setEditTitle(resp.title || "");
    } catch (e) {
      message.error(`拉取详情失败：${String(e)}`);
    } finally {
      setDetailLoading(false);
    }
  };

  const openByOnesKey = (key?: string) => {
    if (!key) return;
    const found = (data?.issues || []).find((it) => it.display_id === key);
    if (found) {
      void loadDetail(found.id);
    } else {
      message.info(`未在当前列表中找到 ${key}`);
    }
  };

  useEffect(() => {
    void loadOverview(false);
    void loadPlan();
  }, []);

  const filteredIssues = useMemo(() => {
    const list = data?.issues || [];
    const q = kw.trim().toLowerCase();
    return list.filter((it) => {
      if (typeFilter !== "all" && it.issue_type?.id !== typeFilter) return false;
      if (catFilter !== "all" && (it.status?.category || "to_do") !== catFilter) return false;
      if (assigneeFilter !== "all" && it.assignee?.id !== assigneeFilter) return false;
      if (sprintFilter !== "all") {
        if (sprintFilter === "__none__" && it.sprint?.id) return false;
        if (sprintFilter !== "__none__" && it.sprint?.id !== sprintFilter) return false;
      }
      if (q && !it.title.toLowerCase().includes(q) && !it.display_id.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [data, kw, typeFilter, catFilter, assigneeFilter, sprintFilter]);

  const { treeIssues, allParentIds } = useMemo(() => {
    const allList = data?.issues || [];
    const allById = new Map<string, OnesIssue>();
    for (const it of allList) allById.set(it.id, it);

    const includeIds = new Set<string>();
    for (const it of filteredIssues) {
      let cur: OnesIssue | undefined = it;
      let guard = 0;
      while (cur && guard < 10) {
        includeIds.add(cur.id);
        const pid: string | undefined = cur.parent?.id;
        cur = pid ? allById.get(pid) : undefined;
        guard += 1;
      }
    }

    const nodeMap = new Map<string, OnesIssue>();
    for (const it of allList) {
      if (includeIds.has(it.id)) {
        nodeMap.set(it.id, { ...it, children: [] });
      }
    }

    const roots: OnesIssue[] = [];
    for (const node of nodeMap.values()) {
      const pid: string | undefined = node.parent?.id;
      if (pid && nodeMap.has(pid)) {
        nodeMap.get(pid)!.children!.push(node);
      } else {
        roots.push(node);
      }
    }

    const parentIds: string[] = [];
    const sortAndClean = (nodes: OnesIssue[]) => {
      nodes.sort((a, b) => {
        const aHas = (a.children?.length || 0) > 0 ? 0 : 1;
        const bHas = (b.children?.length || 0) > 0 ? 0 : 1;
        if (aHas !== bHas) return aHas - bHas;
        return (a.number || 0) - (b.number || 0);
      });
      for (const n of nodes) {
        if (n.children && n.children.length > 0) {
          parentIds.push(n.id);
          sortAndClean(n.children);
        } else {
          delete n.children;
        }
      }
    };
    sortAndClean(roots);
    return { treeIssues: roots, allParentIds: parentIds };
  }, [data, filteredIssues]);

  useEffect(() => {
    if (allParentIds.length > 0) {
      setExpandedRowKeys(allParentIds);
    }
  }, [allParentIds]);

  const handleCreate = async (vals: { title: string; issue_type_id: string; assignee: string; description?: string }) => {
    setSubmitting(true);
    try {
      await request.post("/ones/issues", {
        title: vals.title,
        issue_type_id: vals.issue_type_id,
        assignee: vals.assignee,
        description: vals.description || "",
      });
      message.success("已同步创建到 ONES「Everami-算法」");
      setCreateOpen(false);
      createForm.resetFields();
      void loadOverview(true);
    } catch (e) {
      message.error(`创建失败：${String(e)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateIssue = async (issueId: string, body: { title?: string; assignee?: string }) => {
    setSubmitting(true);
    try {
      await request.put(`/ones/issues/${encodeURIComponent(issueId)}`, body);
      message.success("已同步更新到 ONES");
      void loadOverview(true);
      if (activeId === issueId) void loadDetail(issueId);
    } catch (e) {
      message.error(`更新失败：${String(e)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleTransition = async (issueId: string, workflowId: string, wfName: string) => {
    setSubmitting(true);
    try {
      await request.post(`/ones/issues/${encodeURIComponent(issueId)}/transition`, { workflow_id: workflowId });
      message.success(`状态已流转：${wfName}`);
      void loadOverview(true);
      void loadDetail(issueId);
    } catch (e) {
      message.error(`状态流转失败：${String(e)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddComment = async () => {
    if (!activeId || !commentText.trim()) return;
    setSubmitting(true);
    try {
      await request.post(`/ones/issues/${encodeURIComponent(activeId)}/comments`, { text: commentText.trim() });
      message.success("评论已同步到 ONES");
      setCommentText("");
      void loadDetail(activeId);
    } catch (e) {
      message.error(`发送评论失败：${String(e)}`);
    } finally {
      setSubmitting(false);
    }
  };

  // Weekly goal mutations
  const handleToggleGoalStatus = (weekId: string, goalId: string, nextStatus: WeekGoalItem["status"]) => {
    if (!plan) return;
    const next: ProjectPlan = {
      ...plan,
      weeks: plan.weeks.map((w) =>
        w.id !== weekId
          ? w
          : {
              ...w,
              items: w.items.map((it) => (it.id === goalId ? { ...it, status: nextStatus } : it)),
            }
      ),
    };
    void persistPlan(next, "周目标状态已更新");
  };

  const handleDeleteGoal = (weekId: string, goalId: string) => {
    if (!plan) return;
    const next: ProjectPlan = {
      ...plan,
      weeks: plan.weeks.map((w) =>
        w.id !== weekId ? w : { ...w, items: w.items.filter((it) => it.id !== goalId) }
      ),
    };
    void persistPlan(next, "已删除目标项");
  };

  const handleAddGoal = (vals: { title: string; detail?: string; outcome?: string; status: WeekGoalItem["status"]; ones_key?: string }) => {
    if (!plan) return;
    const newItem: WeekGoalItem = {
      id: `wg-${Date.now()}`,
      title: vals.title.trim(),
      detail: (vals.detail || "").trim(),
      outcome: (vals.outcome || "").trim(),
      status: vals.status,
      ones_key: (vals.ones_key || "").trim() || undefined,
    };
    const next: ProjectPlan = {
      ...plan,
      weeks: plan.weeks.map((w) => (w.id === selectedWeekId ? { ...w, items: [...w.items, newItem] } : w)),
    };
    setAddGoalOpen(false);
    addGoalForm.resetFields();
    void persistPlan(next, "已新增周目标");
  };

  const handleAddGantt = (vals: {
    track: string;
    title: string;
    start: string;
    end: string;
    progress: number;
    status: GanttItem["status"];
    deliverable: string;
    ones_key?: string;
  }) => {
    if (!plan) return;
    const newItem: GanttItem = {
      id: `g-${Date.now()}`,
      track: vals.track,
      title: vals.title.trim(),
      start: vals.start.trim(),
      end: vals.end.trim(),
      progress: Number(vals.progress) || 0,
      status: vals.status,
      owner: "Toky",
      deliverable: (vals.deliverable || "").trim(),
      ones_key: (vals.ones_key || "").trim() || undefined,
    };
    const next: ProjectPlan = { ...plan, gantt: [...plan.gantt, newItem] };
    setAddGanttOpen(false);
    addGanttForm.resetFields();
    void persistPlan(next, "已新增甘特排期");
  };

  const stats = data?.stats;
  const currentPhase = plan?.phases.find((p) => p.status === "in_progress") || plan?.phases[plan.phases.length - 1];
  const currentWeek = plan?.weeks.find((w) => w.tag === "本周") || plan?.weeks[0];
  const currentWeekDone = (currentWeek?.items || []).filter((i) => i.status === "done").length;
  const currentWeekTotal = (currentWeek?.items || []).length;
  const currentWeekPct = currentWeekTotal > 0 ? Math.round((currentWeekDone / currentWeekTotal) * 100) : 0;

  const selectedWeek = plan?.weeks.find((w) => w.id === selectedWeekId) || currentWeek;

  // Gantt calculations
  const monthHeaders = useMemo(() => {
    if (!plan) return [];
    return getMonthHeaders(plan.timeline_start, plan.timeline_end);
  }, [plan]);

  const todayPct = useMemo(() => {
    if (!plan) return 0;
    const s = parseDateMs(plan.timeline_start);
    const e = parseDateMs(plan.timeline_end);
    const now = Date.now();
    return Math.max(0, Math.min(100, ((now - s) / Math.max(1, e - s)) * 100));
  }, [plan]);

  const ganttGrouped = useMemo(() => {
    const map = new Map<string, GanttItem[]>();
    for (const item of plan?.gantt || []) {
      const list = map.get(item.track) || [];
      list.push(item);
      map.set(item.track, list);
    }
    return Array.from(map.entries());
  }, [plan]);

  const renderGanttTab = () => {
    if (!plan) {
      return (
        <div style={{ textAlign: "center", padding: 48 }}>
          <Spin />
        </div>
      );
    }
    const startMs = parseDateMs(plan.timeline_start);
    const endMs = parseDateMs(plan.timeline_end);
    const totalMs = Math.max(1, endMs - startMs);

    return (
      <Space direction="vertical" size={16} style={{ width: "100%" }}>
        {/* 顶部关键指标卡 */}
        <Row gutter={[12, 12]}>
          <Col xs={24} sm={12} lg={6}>
            <Card size="small" style={{ height: "100%" }}>
              <Text type="secondary" style={{ fontSize: 12 }}>当前所处阶段</Text>
              <div style={{ fontSize: 15, fontWeight: 600, marginTop: 4 }}>
                {currentPhase?.name.replace(/^阶段[一二三四五]：/, "") || "-"}
              </div>
              <Space size={6} style={{ marginTop: 6 }}>
                <Tag color="blue" style={{ margin: 0 }}>{currentPhase?.period}</Tag>
                <Text type="secondary" style={{ fontSize: 12 }}>阶段进度 {currentPhase?.progress ?? 0}%</Text>
              </Space>
            </Card>
          </Col>
          <Col xs={24} sm={12} lg={6}>
            <Card size="small" style={{ height: "100%" }}>
              <Text type="secondary" style={{ fontSize: 12 }}>本周目标完成度（{currentWeek?.label}）</Text>
              <div style={{ fontSize: 18, fontWeight: 700, marginTop: 4, color: "#52c41a" }}>
                {currentWeekDone} / {currentWeekTotal} 项
              </div>
              <Progress percent={currentWeekPct} size="small" style={{ margin: "4px 0 0" }} />
            </Card>
          </Col>
          <Col xs={24} sm={12} lg={6}>
            <Card size="small" style={{ height: "100%" }}>
              <Text type="secondary" style={{ fontSize: 12 }}>ONES 工作项整体进度</Text>
              <div style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>
                {stats?.done ?? 0} / {stats?.total ?? 0} 已完成
              </div>
              <Space size={6} style={{ marginTop: 4 }}>
                <Tag color="blue" style={{ margin: 0 }}>进行中 {stats?.in_progress ?? 0}</Tag>
                <Tag style={{ margin: 0 }}>待办 {stats?.todo ?? 0}</Tag>
              </Space>
            </Card>
          </Col>
          <Col xs={24} sm={12} lg={6}>
            <Card size="small" style={{ height: "100%" }}>
              <Text type="secondary" style={{ fontSize: 12 }}>当前核心交付焦点</Text>
              <div style={{ fontSize: 13, marginTop: 6, lineHeight: 1.6 }}>
                <div>• GR5515 实板耗时/功耗联调</div>
                <div>• 皮肤评估 ML 版系统测试</div>
                <div>• 3h 吠叫负例补齐冲刺 95%+</div>
              </div>
            </Card>
          </Col>
        </Row>

        {/* 甘特图卡片 */}
        <Card
          size="small"
          title={
            <Space size={8}>
              <CalendarOutlined />
              <span>项目整体进度甘特图（2026.05 – 2027.01）</span>
              <Tag color="green" style={{ margin: 0 }}>已完成</Tag>
              <Tag color="blue" style={{ margin: 0 }}>进行中</Tag>
              <Tag color="orange" style={{ margin: 0 }}>风险跟进</Tag>
              <Tag style={{ margin: 0 }}>待启动</Tag>
            </Space>
          }
          extra={
            <Button
              size="small"
              icon={<PlusOutlined />}
              onClick={() => {
                addGanttForm.setFieldsValue({
                  track: "IMU 行为识别",
                  status: "in_progress",
                  progress: 20,
                  start: "2026-12-05",
                  end: "2026-12-25",
                });
                setAddGanttOpen(true);
              }}
            >
              新增排期
            </Button>
          }
        >
          <div style={{ overflowX: "auto" }}>
            <div style={{ minWidth: 920 }}>
              {/* 月份表头 */}
              <div style={{ display: "flex", borderBottom: "1px solid rgba(255,255,255,0.12)", paddingBottom: 6, marginBottom: 6 }}>
                <div style={{ width: 290, flexShrink: 0, fontWeight: 600, fontSize: 12, paddingRight: 10 }}>
                  模块 / 关键任务（点击进度条查看 ONES）
                </div>
                <div style={{ flex: 1, position: "relative", height: 22 }}>
                  {monthHeaders.map((mh) => (
                    <div
                      key={mh.label}
                      style={{
                        position: "absolute",
                        left: `${mh.startPct}%`,
                        width: `${mh.widthPct}%`,
                        fontSize: 11,
                        color: "var(--sl-text2)",
                        borderLeft: "1px dashed rgba(255,255,255,0.12)",
                        paddingLeft: 4,
                        boxSizing: "border-box",
                      }}
                    >
                      {mh.label}
                    </div>
                  ))}
                  <div
                    style={{
                      position: "absolute",
                      left: `${todayPct}%`,
                      top: -2,
                      transform: "translateX(-50%)",
                      fontSize: 10,
                      fontWeight: 700,
                      color: "#ff7875",
                      background: "rgba(255,77,79,0.15)",
                      padding: "0 4px",
                      borderRadius: 3,
                    }}
                  >
                    今天
                  </div>
                </div>
              </div>

              {/* 分轨渲染 */}
              {ganttGrouped.map(([track, items]) => (
                <div key={track} style={{ marginBottom: 10 }}>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: "#91caff",
                      padding: "3px 6px",
                      background: "rgba(22, 119, 255, 0.08)",
                      borderRadius: 4,
                      marginBottom: 4,
                    }}
                  >
                    {track}
                  </div>
                  {items.map((item) => {
                    const left = Math.max(0, ((parseDateMs(item.start) - startMs) / totalMs) * 100);
                    const right = Math.min(100, ((parseDateMs(item.end) - startMs) / totalMs) * 100);
                    const width = Math.max(2.2, right - left);
                    const c = ganttBarColor(item.status);
                    return (
                      <div
                        key={item.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          height: 30,
                          borderBottom: "1px solid rgba(255,255,255,0.05)",
                        }}
                      >
                        <div
                          style={{
                            width: 290,
                            flexShrink: 0,
                            paddingRight: 10,
                            fontSize: 12,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                          title={item.title}
                        >
                          {item.ones_key && (
                            <a
                              onClick={() => openByOnesKey(item.ones_key)}
                              style={{ marginRight: 6, fontSize: 11, fontWeight: 600 }}
                            >
                              {item.ones_key}
                            </a>
                          )}
                          <span>{item.title}</span>
                        </div>
                        <div style={{ flex: 1, position: "relative", height: 22 }}>
                          {/* 月份辅助竖线 */}
                          {monthHeaders.map((mh) => (
                            <div
                              key={mh.label}
                              style={{
                                position: "absolute",
                                left: `${mh.startPct}%`,
                                top: 0,
                                bottom: 0,
                                borderLeft: "1px dashed rgba(255,255,255,0.06)",
                              }}
                            />
                          ))}
                          {/* 今日竖线 */}
                          <div
                            style={{
                              position: "absolute",
                              left: `${todayPct}%`,
                              top: -4,
                              bottom: -4,
                              width: 1.5,
                              background: "rgba(255, 77, 79, 0.7)",
                              zIndex: 2,
                            }}
                          />
                          {/* 甘特条 */}
                          <Tooltip
                            title={
                              <div style={{ fontSize: 12 }}>
                                <div style={{ fontWeight: 600 }}>{item.title}</div>
                                <div>排期：{item.start} ~ {item.end}（{item.progress}%）</div>
                                <div>交付物：{item.deliverable || "-"}</div>
                                {item.ones_key && <div>关联 ONES：{item.ones_key}（点击查看）</div>}
                              </div>
                            }
                          >
                            <div
                              onClick={() => openByOnesKey(item.ones_key)}
                              style={{
                                position: "absolute",
                                left: `${left}%`,
                                width: `${width}%`,
                                top: 2,
                                height: 18,
                                background: c.bg,
                                border: `1px solid ${c.border}`,
                                borderRadius: 4,
                                overflow: "hidden",
                                cursor: item.ones_key ? "pointer" : "default",
                                zIndex: 3,
                              }}
                            >
                              <div
                                style={{
                                  width: `${Math.max(0, Math.min(100, item.progress))}%`,
                                  height: "100%",
                                  background: c.fill,
                                  opacity: 0.85,
                                }}
                              />
                              <span
                                style={{
                                  position: "absolute",
                                  inset: 0,
                                  display: "flex",
                                  alignItems: "center",
                                  padding: "0 6px",
                                  fontSize: 10,
                                  fontWeight: 600,
                                  color: "#fff",
                                  textShadow: "0 1px 2px rgba(0,0,0,0.7)",
                                  whiteSpace: "nowrap",
                                  overflow: "hidden",
                                }}
                              >
                                {item.progress}%
                              </span>
                            </div>
                          </Tooltip>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </Card>

        {/* 阶段路线图与交付物 */}
        <Card
          size="small"
          title={
            <Space size={8}>
              <FlagOutlined />
              <span>五阶段整体计划与各阶段核心交付物</span>
            </Space>
          }
        >
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            {plan.phases.map((ph) => {
              const pColor = ph.status === "done" ? "green" : ph.status === "in_progress" ? "blue" : "default";
              const pLabel = ph.status === "done" ? "已完成" : ph.status === "in_progress" ? "当前进行中" : "待启动";
              return (
                <Card
                  key={ph.id}
                  size="small"
                  style={{
                    borderColor: ph.status === "in_progress" ? "rgba(22, 119, 255, 0.55)" : undefined,
                    background: ph.status === "in_progress" ? "rgba(22, 119, 255, 0.04)" : undefined,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <Space size={8} wrap>
                      <Text strong style={{ fontSize: 14 }}>{ph.name}</Text>
                      <Tag color={pColor} style={{ margin: 0 }}>{pLabel}</Tag>
                      <Tag style={{ margin: 0 }}>{ph.period}</Tag>
                    </Space>
                    <div style={{ width: 170 }}>
                      <Progress percent={ph.progress} size="small" style={{ margin: 0 }} />
                    </div>
                  </div>
                  <Text type="secondary" style={{ fontSize: 12, display: "block", margin: "6px 0 10px" }}>
                    阶段目标：{ph.goal}
                  </Text>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))", gap: 8 }}>
                    {ph.deliverables.map((d, idx) => (
                      <div
                        key={idx}
                        style={{
                          padding: "8px 10px",
                          borderRadius: 6,
                          border: "1px solid rgba(255,255,255,0.08)",
                          background: "rgba(255,255,255,0.02)",
                        }}
                      >
                        <Space size={6} align="start">
                          {d.status === "done" ? (
                            <CheckCircleFilled style={{ color: "#52c41a", marginTop: 3 }} />
                          ) : d.status === "in_progress" ? (
                            <SyncOutlined spin style={{ color: "#1677ff", marginTop: 3 }} />
                          ) : (
                            <ClockCircleOutlined style={{ color: "#888", marginTop: 3 }} />
                          )}
                          <div>
                            <div style={{ fontSize: 13, fontWeight: 500 }}>
                              {d.title}
                              {d.ones_key && (
                                <a
                                  onClick={() => openByOnesKey(d.ones_key)}
                                  style={{ marginLeft: 6, fontSize: 11, fontWeight: 600 }}
                                >
                                  {d.ones_key}
                                </a>
                              )}
                            </div>
                            <Text type="secondary" style={{ fontSize: 12 }}>{d.evidence}</Text>
                          </div>
                        </Space>
                      </div>
                    ))}
                  </div>
                </Card>
              );
            })}
          </Space>
        </Card>
      </Space>
    );
  };

  const renderWeeklyTab = () => {
    if (!plan) {
      return (
        <div style={{ textAlign: "center", padding: 48 }}>
          <Spin />
        </div>
      );
    }

    const allWeeks = plan.weeks || [];
    const months = Array.from(
      new Set(allWeeks.map((w) => w.month || w.label.slice(0, 7).replace(".", "-")))
    );
    const visibleWeeks =
      weekMonthFilter === "all"
        ? allWeeks
        : allWeeks.filter((w) => (w.month || w.label.slice(0, 7).replace(".", "-")) === weekMonthFilter);

    const wk = visibleWeeks.find((w) => w.id === selectedWeekId) || visibleWeeks[0] || selectedWeek;
    const doneCnt = (wk?.items || []).filter((i) => i.status === "done").length;
    const totalCnt = (wk?.items || []).length;
    const pct = totalCnt > 0 ? Math.round((doneCnt / totalCnt) * 100) : 0;

    return (
      <Space direction="vertical" size={12} style={{ width: "100%" }}>
        {/* 顶部月份筛选 + 视图切换 */}
        <Card size="small">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <Space size={6} wrap>
              <Button
                size="small"
                type={weekMonthFilter === "all" ? "primary" : "default"}
                onClick={() => setWeekMonthFilter("all")}
              >
                全部（{allWeeks.length} 周）
              </Button>
              {months.map((m) => (
                <Button
                  key={m}
                  size="small"
                  type={weekMonthFilter === m ? "primary" : "default"}
                  onClick={() => {
                    setWeekMonthFilter(m);
                    const first = allWeeks.find((w) => (w.month || w.label.slice(0, 7).replace(".", "-")) === m);
                    if (first) setSelectedWeekId(first.id);
                  }}
                >
                  {m}
                </Button>
              ))}
            </Space>
            <Space size={8}>
              <Segmented
                size="small"
                value={weekDisplayMode}
                onChange={(v) => setWeekDisplayMode(v as "detail" | "timeline")}
                options={[
                  { label: "逐周详情", value: "detail" },
                  { label: "全周期纵览", value: "timeline" },
                ]}
              />
              {wk && (
                <Button
                  size="small"
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    setSelectedWeekId(wk.id);
                    addGoalForm.setFieldsValue({ status: wk.tag === "下周计划" ? "todo" : "in_progress" });
                    setAddGoalOpen(true);
                  }}
                >
                  新增目标
                </Button>
              )}
            </Space>
          </div>
        </Card>

        {weekDisplayMode === "timeline" ? (
          <Card size="small" title={`入职以来全周期周报纵览（共 ${visibleWeeks.length} 周 · 2026.05 – 2026.12）`}>
            <Table
              rowKey="id"
              size="small"
              pagination={false}
              dataSource={visibleWeeks}
              columns={[
                {
                  title: "周期",
                  width: 175,
                  render: (_, w: WeekPlan) => (
                    <a
                      style={{ fontWeight: 600 }}
                      onClick={() => {
                        setSelectedWeekId(w.id);
                        setWeekDisplayMode("detail");
                      }}
                    >
                      {w.label}
                    </a>
                  ),
                },
                {
                  title: "状态 / 进度",
                  width: 110,
                  render: (_, w: WeekPlan) => (
                    <Tag color={w.tag === "本周" ? "blue" : w.tag === "下周计划" ? "purple" : "green"} style={{ margin: 0 }}>
                      {w.tag}
                    </Tag>
                  ),
                },
                {
                  title: "完成度",
                  width: 90,
                  render: (_, w: WeekPlan) => {
                    const d = w.items.filter((i) => i.status === "done").length;
                    return <Text type="secondary" style={{ fontSize: 12 }}>{d} / {w.items.length}</Text>;
                  },
                },
                {
                  title: "本周核心进展与产出摘要",
                  dataIndex: "summary",
                  render: (v: string) => <Text style={{ fontSize: 12 }}>{v}</Text>,
                },
                {
                  title: "操作",
                  width: 85,
                  render: (_, w: WeekPlan) => (
                    <Button
                      size="small"
                      onClick={() => {
                        setSelectedWeekId(w.id);
                        setWeekDisplayMode("detail");
                      }}
                    >
                      看详情
                    </Button>
                  ),
                },
              ]}
            />
          </Card>
        ) : (
          <Row gutter={12} align="top">
            {/* 左侧全部周列表 */}
            <Col xs={24} lg={6}>
              <Card
                size="small"
                title={<Text style={{ fontSize: 12 }}>周次列表（{visibleWeeks.length} 周）</Text>}
                styles={{ body: { padding: 6, maxHeight: 620, overflowY: "auto" } }}
              >
                <Space direction="vertical" size={4} style={{ width: "100%" }}>
                  {visibleWeeks.map((w) => {
                    const isSel = w.id === wk?.id;
                    const wDone = w.items.filter((i) => i.status === "done").length;
                    return (
                      <div
                        key={w.id}
                        onClick={() => setSelectedWeekId(w.id)}
                        style={{
                          padding: "8px 10px",
                          borderRadius: 6,
                          cursor: "pointer",
                          border: isSel ? "1px solid #1677ff" : "1px solid rgba(255,255,255,0.06)",
                          background: isSel ? "rgba(22, 119, 255, 0.14)" : "rgba(255,255,255,0.02)",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                          <Text strong={isSel} style={{ fontSize: 12 }}>{w.label}</Text>
                          <Tag
                            color={w.tag === "本周" ? "blue" : w.tag === "下周计划" ? "purple" : "green"}
                            style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 4px" }}
                          >
                            {w.tag}
                          </Tag>
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 4 }}>
                          <Text
                            type="secondary"
                            style={{ fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 165 }}
                          >
                            {w.summary}
                          </Text>
                          <Text type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>
                            {wDone}/{w.items.length}
                          </Text>
                        </div>
                      </div>
                    );
                  })}
                </Space>
              </Card>
            </Col>

            {/* 右侧选中周详情 */}
            <Col xs={24} lg={18}>
              {wk && (
                <Card
                  size="small"
                  title={
                    <Space size={8}>
                      <CalendarOutlined />
                      <span>{wk.label} 周目标与执行追踪</span>
                      <Tag color={wk.tag === "本周" ? "blue" : wk.tag === "下周计划" ? "purple" : "green"}>{wk.tag}</Tag>
                    </Space>
                  }
                  extra={
                    <div style={{ width: 200, display: "flex", alignItems: "center", gap: 8 }}>
                      <Text type="secondary" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                        完成 {doneCnt}/{totalCnt}
                      </Text>
                      <Progress percent={pct} size="small" style={{ margin: 0, flex: 1 }} />
                    </div>
                  }
                >
                  <Alert
                    type={wk.tag === "本周" ? "info" : wk.tag === "下周计划" ? "warning" : "success"}
                    showIcon
                    message={`周核心目标摘要：${wk.summary}`}
                    style={{ marginBottom: 12 }}
                  />
                  <Table
                    rowKey="id"
                    size="small"
                    loading={planSaving}
                    pagination={false}
                    dataSource={wk.items}
                    columns={[
                      {
                        title: "完成状态",
                        width: 120,
                        render: (_, r: WeekGoalItem) => (
                          <Select
                            size="small"
                            style={{ width: 105 }}
                            value={r.status}
                            onChange={(val) => handleToggleGoalStatus(wk.id, r.id, val)}
                            options={[
                              { label: "✅ 已完成", value: "done" },
                              { label: "🔄 进行中", value: "in_progress" },
                              { label: "⏳ 待开始", value: "todo" },
                              { label: "⚠️ 阻塞", value: "blocked" },
                            ]}
                          />
                        ),
                      },
                      {
                        title: "本周目标 / 要做什么",
                        render: (_, r: WeekGoalItem) => (
                          <div>
                            <div style={{ fontWeight: 600, fontSize: 13 }}>
                              {r.title}
                              {r.ones_key && (
                                <a
                                  onClick={() => openByOnesKey(r.ones_key)}
                                  style={{ marginLeft: 8, fontSize: 11, fontWeight: 600 }}
                                >
                                  {r.ones_key}
                                </a>
                              )}
                            </div>
                            {r.detail && <Text type="secondary" style={{ fontSize: 12 }}>{r.detail}</Text>}
                          </div>
                        ),
                      },
                      {
                        title: "完成情况 / 交付产出",
                        width: 270,
                        render: (_, r: WeekGoalItem) => (
                          <Space size={4}>
                            {r.status === "blocked" && <ExclamationCircleOutlined style={{ color: "#fa8c16" }} />}
                            <Text style={{ fontSize: 12 }}>{r.outcome || "-"}</Text>
                          </Space>
                        ),
                      },
                      {
                        title: "操作",
                        width: 65,
                        render: (_, r: WeekGoalItem) => (
                          <Popconfirm title="删除这条周目标？" onConfirm={() => handleDeleteGoal(wk.id, r.id)}>
                            <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                          </Popconfirm>
                        ),
                      },
                    ]}
                  />
                </Card>
              )}
            </Col>
          </Row>
        )}
      </Space>
    );
  };

  const renderOnesIssuesTab = () => (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <Space size={16} wrap style={{ width: "100%", justifyContent: "space-between" }}>
        <Space size={8} wrap>
          <Tag style={{ fontSize: 12, padding: "2px 8px" }}>总工作项：{stats?.total ?? 0}</Tag>
          <Tag color="default" style={{ fontSize: 12, padding: "2px 8px" }}>待办：{stats?.todo ?? 0}</Tag>
          <Tag color="blue" style={{ fontSize: 12, padding: "2px 8px" }}>进行中：{stats?.in_progress ?? 0}</Tag>
          <Tag color="green" style={{ fontSize: 12, padding: "2px 8px" }}>已完成：{stats?.done ?? 0}</Tag>
        </Space>
        <div style={{ width: 220, display: "flex", alignItems: "center", gap: 8 }}>
          <Text type="secondary" style={{ fontSize: 12, whiteSpace: "nowrap" }}>完成度</Text>
          <Progress percent={stats?.progress_pct ?? 0} size="small" style={{ margin: 0, flex: 1 }} />
        </div>
      </Space>

      <Space size={8} wrap style={{ width: "100%", justifyContent: "space-between" }}>
        <Space size={8} wrap>
          <Input.Search
            allowClear
            size="small"
            placeholder="搜索编号或标题..."
            style={{ width: 210 }}
            value={kw}
            onChange={(e) => setKw(e.target.value)}
          />
          <Select
            size="small"
            style={{ width: 115 }}
            value={typeFilter}
            onChange={setTypeFilter}
            options={[
              { label: "全部类型", value: "all" },
              ...(data?.issue_types || []).map((t) => ({ label: t.name, value: t.id })),
            ]}
          />
          <Select
            size="small"
            style={{ width: 115 }}
            value={catFilter}
            onChange={setCatFilter}
            options={[
              { label: "全部状态", value: "all" },
              { label: "待办", value: "to_do" },
              { label: "进行中", value: "in_progress" },
              { label: "已完成", value: "done" },
            ]}
          />
          <Select
            size="small"
            style={{ width: 125 }}
            value={assigneeFilter}
            onChange={setAssigneeFilter}
            options={[
              { label: "全部负责人", value: "all" },
              ...(data?.members || []).map((m) => ({ label: m.name, value: m.id })),
            ]}
          />
          {(data?.sprints || []).length > 0 && (
            <Select
              size="small"
              style={{ width: 135 }}
              value={sprintFilter}
              onChange={setSprintFilter}
              options={[
                { label: "全部迭代", value: "all" },
                { label: "未规划迭代", value: "__none__" },
                ...(data?.sprints || []).map((s) => ({ label: s.name, value: s.id })),
              ]}
            />
          )}
        </Space>
        <Space size={6}>
          {viewMode === "tree" && allParentIds.length > 0 && (
            <>
              <Button size="small" onClick={() => setExpandedRowKeys(allParentIds)}>
                展开全部
              </Button>
              <Button size="small" onClick={() => setExpandedRowKeys([])}>
                收起全部
              </Button>
            </>
          )}
          <Segmented
            size="small"
            value={viewMode}
            onChange={(v) => setViewMode(v as "tree" | "flat")}
            options={[
              { label: "层级视图", value: "tree", icon: <ApartmentOutlined /> },
              { label: "平铺视图", value: "flat", icon: <UnorderedListOutlined /> },
            ]}
          />
        </Space>
      </Space>

      <Table
        rowKey="id"
        size="small"
        loading={loading}
        dataSource={viewMode === "tree" ? treeIssues : filteredIssues}
        expandable={
          viewMode === "tree"
            ? {
                expandedRowKeys,
                onExpandedRowsChange: (keys) => setExpandedRowKeys(keys as string[]),
                indentSize: 20,
              }
            : undefined
        }
        pagination={viewMode === "tree" ? false : { pageSize: 25, showTotal: (t) => `共 ${t} 项` }}
        columns={[
          {
            title: "工作项",
            dataIndex: "title",
            render: (v: string, r: OnesIssue) => {
              const kids = r.children || [];
              const kidsDone = kids.filter((k) => k.status?.category === "done").length;
              return (
                <Space size={6} wrap={false}>
                  <a onClick={() => void loadDetail(r.id)} style={{ fontWeight: 600, whiteSpace: "nowrap" }}>
                    {r.display_id}
                  </a>
                  <a
                    onClick={() => void loadDetail(r.id)}
                    style={{ color: "inherit", fontWeight: kids.length > 0 ? 600 : 400 }}
                  >
                    {v}
                  </a>
                  {viewMode === "tree" && kids.length > 0 && (
                    <Tag style={{ margin: 0, fontSize: 11 }} color={kidsDone === kids.length ? "green" : "default"}>
                      {kidsDone}/{kids.length}
                    </Tag>
                  )}
                </Space>
              );
            },
          },
          {
            title: "类型",
            width: 78,
            render: (_, r: OnesIssue) => (
              <Tag color={typeColor(r.issue_type?.name)} style={{ margin: 0 }}>
                {r.issue_type?.name || "-"}
              </Tag>
            ),
          },
          {
            title: "状态",
            width: 105,
            render: (_, r: OnesIssue) => (
              <Tag color={statusColor(r.status?.category)} style={{ margin: 0 }}>
                {r.status?.name || "-"}
              </Tag>
            ),
          },
          {
            title: "优先级",
            width: 75,
            render: (_, r: OnesIssue) =>
              r.priority?.name ? (
                <Tag color={priorityColor(r.priority.name)} style={{ margin: 0 }}>
                  {r.priority.name}
                </Tag>
              ) : (
                "-"
              ),
          },
          {
            title: "负责人",
            width: 125,
            render: (_, r: OnesIssue) => (
              <Select
                size="small"
                style={{ width: 110 }}
                value={r.assignee?.id || undefined}
                placeholder="未指派"
                options={(data?.members || []).map((m) => ({ label: m.name, value: m.id }))}
                onChange={(val) => void handleUpdateIssue(r.id, { assignee: val })}
              />
            ),
          },
          {
            title: "操作",
            width: 135,
            render: (_, r: OnesIssue) => (
              <Space size={4}>
                <Button size="small" onClick={() => void loadDetail(r.id)}>
                  详情/改状态
                </Button>
                <Button size="small" type="link" icon={<ExportOutlined />} href={r.web_url} target="_blank" />
              </Space>
            ),
          },
        ]}
      />
    </Space>
  );

  return (
    <Space direction="vertical" size={14} style={{ width: "100%" }}>
      <Card
        size="small"
        title={
          <Space size={8} wrap>
            <ProjectOutlined />
            <Title level={5} style={{ margin: 0 }}>
              {data?.project?.name || "Everami-算法"} · 项目管理
            </Title>
            <Tag color="blue" style={{ margin: 0 }}>ONES · {data?.project?.key || "IMU"}</Tag>
            {data?.project?.status?.name && (
              <Tag color="orange" style={{ margin: 0 }}>{data.project.status.name}</Tag>
            )}
            {data?.project?.owner?.name && (
              <Text type="secondary" style={{ fontSize: 12 }}>负责人：{data.project.owner.name}</Text>
            )}
          </Space>
        }
        extra={
          <Space size={8}>
            {data?.project?.web_url && (
              <Button size="small" icon={<ExportOutlined />} href={data.project.web_url} target="_blank">
                打开 ONES
              </Button>
            )}
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => {
                void loadOverview(true);
                void loadPlan();
              }}
            >
              同步 ONES
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => {
                const defType = data?.issue_types?.find((t) => t.name === "任务")?.id || data?.issue_types?.[0]?.id;
                const defOwner = data?.project?.owner?.id || data?.members?.[0]?.id;
                createForm.setFieldsValue({ issue_type_id: defType, assignee: defOwner });
                setCreateOpen(true);
              }}
            >
              新建工作项
            </Button>
          </Space>
        }
      >
        {errMsg && <Alert type="error" showIcon message={errMsg} style={{ marginBottom: 12 }} />}

        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: "roadmap",
              label: (
                <Space size={6}>
                  <FlagOutlined />
                  <span>总体计划 & 甘特图</span>
                </Space>
              ),
              children: renderGanttTab(),
            },
            {
              key: "weekly",
              label: (
                <Space size={6}>
                  <CalendarOutlined />
                  <span>周目标与推进（{currentWeekDone}/{currentWeekTotal}）</span>
                </Space>
              ),
              children: renderWeeklyTab(),
            },
            {
              key: "issues",
              label: (
                <Space size={6}>
                  <ApartmentOutlined />
                  <span>ONES 工作项（{stats?.total ?? 0}）</span>
                </Space>
              ),
              children: renderOnesIssuesTab(),
            },
          ]}
        />
      </Card>

      {/* ONES 详情抽屉 */}
      <Drawer
        open={!!activeId}
        width={560}
        onClose={() => {
          setActiveId(null);
          setDetail(null);
        }}
        title={
          detail ? (
            <Space size={8}>
              <Tag color={typeColor(detail.issue_type?.name)} style={{ margin: 0 }}>
                {detail.issue_type?.name}
              </Tag>
              <span>{detail.display_id}</span>
              <Tag color={statusColor(detail.status?.category)} style={{ margin: 0 }}>
                {detail.status?.name}
              </Tag>
            </Space>
          ) : (
            "工作项详情"
          )
        }
        extra={
          detail?.web_url && (
            <Button size="small" icon={<ExportOutlined />} href={detail.web_url} target="_blank">
              ONES 原页
            </Button>
          )
        }
      >
        {detailLoading || !detail ? (
          <div style={{ textAlign: "center", padding: 40 }}>
            <Spin />
          </div>
        ) : (
          <Space direction="vertical" size={14} style={{ width: "100%" }}>
            <div>
              <Text type="secondary" style={{ fontSize: 12 }}>标题</Text>
              <Space.Compact style={{ width: "100%", marginTop: 4 }}>
                <Input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
                <Button
                  type="primary"
                  loading={submitting}
                  disabled={editTitle.trim() === detail.title}
                  onClick={() => void handleUpdateIssue(detail.id, { title: editTitle })}
                >
                  保存
                </Button>
              </Space.Compact>
            </div>

            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 6 }}>
                流转状态（实时同步 ONES 工作流）
              </Text>
              {detail.workflows.length > 0 ? (
                <Space size={6} wrap>
                  {detail.workflows.map((wf) => (
                    <Button
                      key={wf.id}
                      size="small"
                      loading={submitting}
                      onClick={() => void handleTransition(detail.id, wf.id, wf.name)}
                    >
                      {wf.name}
                      {wf.target_status ? ` → ${wf.target_status}` : ""}
                    </Button>
                  ))}
                </Space>
              ) : (
                <Text type="secondary" style={{ fontSize: 12 }}>当前状态无可流转步骤</Text>
              )}
            </div>

            <Space size={16} wrap>
              <div>
                <Text type="secondary" style={{ fontSize: 12 }}>负责人：</Text>
                <Select
                  size="small"
                  style={{ width: 120 }}
                  value={detail.assignee?.id || undefined}
                  options={(data?.members || []).map((m) => ({ label: m.name, value: m.id }))}
                  onChange={(val) => void handleUpdateIssue(detail.id, { assignee: val })}
                />
              </div>
              <Text type="secondary" style={{ fontSize: 12 }}>创建者：{detail.creator?.name || "-"}</Text>
              <Text type="secondary" style={{ fontSize: 12 }}>创建时间：{fmtOnesTime(detail.create_time)}</Text>
            </Space>

            <Divider style={{ margin: "6px 0" }} />

            <div>
              <Text strong style={{ fontSize: 13 }}>描述</Text>
              <Paragraph style={{ marginTop: 6, whiteSpace: "pre-wrap", fontSize: 13 }}>
                {detail.description ? detail.description.replace(/<[^>]+>/g, "") : "（无描述）"}
              </Paragraph>
            </div>

            <Divider style={{ margin: "6px 0" }} />

            <div>
              <Text strong style={{ fontSize: 13 }}>进展与评论（{detail.comments.length}）</Text>
              <List
                size="small"
                style={{ marginTop: 6 }}
                locale={{ emptyText: "暂无评论" }}
                dataSource={detail.comments}
                renderItem={(c) => (
                  <List.Item style={{ padding: "8px 0" }}>
                    <div style={{ width: "100%" }}>
                      <Space size={8}>
                        <Text strong style={{ fontSize: 12 }}>{c.owner?.name || "-"}</Text>
                        <Text type="secondary" style={{ fontSize: 11 }}>{fmtOnesTime(c.create_time)}</Text>
                      </Space>
                      <div style={{ marginTop: 4, fontSize: 13, whiteSpace: "pre-wrap" }}>
                        {c.text.replace(/<[^>]+>/g, "")}
                      </div>
                    </div>
                  </List.Item>
                )}
              />
              <Space.Compact style={{ width: "100%", marginTop: 8 }}>
                <Input
                  placeholder="写一条进展或评论，实时同步到 ONES..."
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  onPressEnter={() => void handleAddComment()}
                />
                <Button type="primary" icon={<SendOutlined />} loading={submitting} onClick={() => void handleAddComment()}>
                  发送
                </Button>
              </Space.Compact>
            </div>
          </Space>
        )}
      </Drawer>

      {/* 新建 ONES 工作项 */}
      <Modal
        title="新建工作项（同步到 ONES · Everami-算法）"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        footer={null}
      >
        <Form form={createForm} layout="vertical" onFinish={(v) => void handleCreate(v)}>
          <Form.Item name="issue_type_id" label="工作项类型" rules={[{ required: true, message: "请选择类型" }]}>
            <Select
              options={(data?.issue_types || [])
                .filter((t) => !t.isSub)
                .map((t) => ({ label: t.name, value: t.id }))}
            />
          </Form.Item>
          <Form.Item name="title" label="标题" rules={[{ required: true, message: "请输入标题" }]}>
            <Input placeholder="例如：优化抓挠识别夜间误报率" />
          </Form.Item>
          <Form.Item name="assignee" label="负责人" rules={[{ required: true, message: "请选择负责人" }]}>
            <Select options={(data?.members || []).map((m) => ({ label: m.name, value: m.id }))} />
          </Form.Item>
          <Form.Item name="description" label="描述（选填）">
            <Input.TextArea rows={3} placeholder="背景、验收标准或相关链接..." />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={submitting}>
            创建并同步到 ONES
          </Button>
        </Form>
      </Modal>

      {/* 新增周目标 */}
      <Modal
        title={`新增目标（${selectedWeek?.label || ""}）`}
        open={addGoalOpen}
        onCancel={() => setAddGoalOpen(false)}
        footer={null}
      >
        <Form form={addGoalForm} layout="vertical" onFinish={handleAddGoal}>
          <Form.Item name="title" label="本周目标 / 要做什么" rules={[{ required: true, message: "请输入目标" }]}>
            <Input placeholder="例如：完成 GR5515 实板 24h 功耗实测" />
          </Form.Item>
          <Form.Item name="detail" label="执行说明（选填）">
            <Input.TextArea rows={2} placeholder="具体动作或依赖方..." />
          </Form.Item>
          <Form.Item name="outcome" label="预期交付 / 完成情况（选填）">
            <Input placeholder="例如：输出实测电流数据表" />
          </Form.Item>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="status" label="状态" rules={[{ required: true }]}>
                <Select
                  options={[
                    { label: "⏳ 待开始", value: "todo" },
                    { label: "🔄 进行中", value: "in_progress" },
                    { label: "✅ 已完成", value: "done" },
                    { label: "⚠️ 阻塞", value: "blocked" },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="ones_key" label="关联 ONES 编号（选填）">
                <Input placeholder="例如：IMU-74" />
              </Form.Item>
            </Col>
          </Row>
          <Button type="primary" htmlType="submit" block loading={planSaving}>
            添加到本周目标
          </Button>
        </Form>
      </Modal>

      {/* 新增甘特排期 */}
      <Modal
        title="新增甘特图排期"
        open={addGanttOpen}
        onCancel={() => setAddGanttOpen(false)}
        footer={null}
      >
        <Form form={addGanttForm} layout="vertical" onFinish={handleAddGantt}>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="track" label="所属模块" rules={[{ required: true }]}>
                <Select
                  options={[
                    { label: "数据采集与运维", value: "数据采集与运维" },
                    { label: "数据标注与评测", value: "数据标注与评测" },
                    { label: "IMU 行为识别", value: "IMU 行为识别" },
                    { label: "端侧 TinyML 部署", value: "端侧 TinyML 部署" },
                    { label: "皮肤健康评估", value: "皮肤健康评估" },
                    { label: "发布与风险", value: "发布与风险" },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="status" label="状态" rules={[{ required: true }]}>
                <Select
                  options={[
                    { label: "进行中", value: "in_progress" },
                    { label: "已完成", value: "done" },
                    { label: "待启动", value: "pending" },
                    { label: "风险跟进", value: "risk" },
                  ]}
                />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="title" label="任务名称" rules={[{ required: true, message: "请输入任务名称" }]}>
            <Input placeholder="例如：GR5515 犬只佩戴实测验证" />
          </Form.Item>
          <Row gutter={12}>
            <Col span={8}>
              <Form.Item name="start" label="开始日期" rules={[{ required: true }]}>
                <Input placeholder="2026-12-05" />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="end" label="结束日期" rules={[{ required: true }]}>
                <Input placeholder="2026-12-20" />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="progress" label="进度(%)" rules={[{ required: true }]}>
                <Input type="number" min={0} max={100} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="deliverable" label="阶段交付物">
            <Input placeholder="例如：输出实板耗时/电流测试报告" />
          </Form.Item>
          <Form.Item name="ones_key" label="关联 ONES 编号（选填）">
            <Input placeholder="例如：IMU-74" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={planSaving}>
            添加到甘特图
          </Button>
        </Form>
      </Modal>
    </Space>
  );
}
