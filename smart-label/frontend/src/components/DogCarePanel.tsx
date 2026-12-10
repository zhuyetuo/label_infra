import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Checkbox,
  DatePicker,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Popover,
  Tabs,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import { CheckOutlined, DeleteOutlined, EditOutlined, PlusOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import {
  createCareEvent,
  deleteCareEvent,
  getCareLogs,
  listDogCareLogs,
  toggleCareEntry,
  updateCareEvent,
  type CareLogDog,
  type CareLogEvent,
} from "@/api/dogs";

const { Text } = Typography;

const CARE_CATEGORIES = ["药浴", "驱虫", "打针用药", "洗澡", "其他"] as const;

const CAT_COLOR: Record<string, string> = {
  药浴: "cyan",
  驱虫: "purple",
  打针用药: "magenta",
  洗澡: "blue",
  其他: "default",
};

const QUICK_TEMPLATES = [
  { category: "药浴", title: "药浴（双甲米+碘伏+妇炎洁）" },
  { category: "驱虫", title: "驱虫（巴士驱吡虫啉莫西克丁）" },
  { category: "打针用药", title: "注射头孢" },
  { category: "洗澡", title: "洗澡" },
];

const SKIN_TAG_COLOR: Record<string, string> = {
  S0: "green",
  S1: "gold",
  S2: "red",
};

const SKIN_TAG_TEXT: Record<string, string> = {
  S0: "S0正常",
  S1: "S1轻度",
  S2: "S2中重度",
};

interface Props {
  canEdit: boolean;
  sites: readonly string[];
  siteLabel: (s: string) => string;
}

export default function DogCarePanel({ canEdit, sites, siteLabel }: Props) {
  const qc = useQueryClient();
  const defaultSite = sites.includes("佛山博朗旺狗场") ? "佛山博朗旺狗场" : sites[0] || "佛山博朗旺狗场";
  const [site, setSite] = useState<string>(defaultSite);
  const [catFilter, setCatFilter] = useState<string>("all");
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<CareLogEvent | null>(null);
  const [saving, setSaving] = useState(false);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);
  const [openCell, setOpenCell] = useState<string | null>(null);
  const [cellNote, setCellNote] = useState<string>("");
  const [form] = Form.useForm();

  const { data, isLoading } = useQuery({
    queryKey: ["dog-care-logs", site],
    queryFn: () => getCareLogs(site),
  });

  const dogs: CareLogDog[] = data?.dogs ?? [];
  const allEvents: CareLogEvent[] = data?.events ?? [];
  const events = useMemo(
    () => (catFilter === "all" ? allEvents : allEvents.filter((e) => (e.category || "其他") === catFilter)),
    [allEvents, catFilter]
  );

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["dog-care-logs", site] });
    qc.invalidateQueries({ queryKey: ["dog-care-timeline"] });
  };

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({
      event_date: dayjs(),
      date_label: "",
      category: "药浴",
      title: "",
      note: "",
      dog_ids: dogs.map((d) => d.id),
    });
    setModalOpen(true);
  };

  const openEdit = (ev: CareLogEvent) => {
    setEditing(ev);
    form.setFieldsValue({
      event_date: ev.event_date ? dayjs(ev.event_date) : null,
      date_label: ev.date_label || "",
      category: ev.category || "其他",
      title: ev.title,
      note: ev.note || "",
    });
    setModalOpen(true);
  };

  const handleSubmit = async () => {
    const v = await form.validateFields();
    setSaving(true);
    try {
      const evDate = v.event_date ? dayjs(v.event_date).format("YYYY-MM-DD") : null;
      const dLabel = (v.date_label || "").trim() || (v.event_date ? dayjs(v.event_date).format("M.D") : "不确定时间");
      if (editing) {
        await updateCareEvent(editing.id, {
          event_date: evDate,
          date_label: dLabel,
          category: v.category || null,
          title: v.title,
          note: v.note || null,
        });
        message.success("已更新护理记录");
      } else {
        await createCareEvent({
          site,
          event_date: evDate,
          date_label: dLabel,
          category: v.category || null,
          title: v.title,
          note: v.note || null,
          dog_ids: v.dog_ids || [],
        });
        message.success("已新增护理记录");
      }
      setModalOpen(false);
      refresh();
    } finally {
      setSaving(false);
    }
  };

  const handleSetCell = async (ev: CareLogEvent, dog: CareLogDog, done: boolean, note: string | null) => {
    if (!canEdit) return;
    const key = `${ev.id}-${dog.id}`;
    if (togglingKey === key) return;
    setTogglingKey(key);
    setOpenCell(null);
    try {
      await toggleCareEntry(ev.id, dog.id, { done, note: note ?? "" });
      refresh();
    } finally {
      setTogglingKey(null);
    }
  };

  const handleDelete = async (evId: number) => {
    await deleteCareEvent(evId);
    message.success("已删除");
    refresh();
  };

  const columns: ColumnsType<CareLogEvent> = [
    {
      title: "日期",
      dataIndex: "date_label",
      key: "date_label",
      width: 105,
      fixed: "left",
      render: (val: string, r) => (
        <Tooltip title={r.event_date ? `记录日期：${r.event_date}` : "未指定具体日期"}>
          <Text strong style={{ fontSize: 12, whiteSpace: "nowrap" }}>
            {val}
          </Text>
        </Tooltip>
      ),
    },
    {
      title: "具体事项",
      dataIndex: "title",
      key: "title",
      width: 240,
      fixed: "left",
      render: (title: string, r) => (
        <div>
          <Space size={4} wrap={false}>
            {r.category && (
              <Tag color={CAT_COLOR[r.category] || "default"} style={{ margin: 0, fontSize: 11, lineHeight: "18px" }}>
                {r.category}
              </Tag>
            )}
            <Text style={{ fontSize: 13 }}>{title}</Text>
          </Space>
          {r.note && (
            <div style={{ fontSize: 11, color: "#8c8c8c", marginTop: 2 }}>{r.note}</div>
          )}
        </div>
      ),
    },
    ...dogs.map((d) => ({
      title: (
        <div style={{ textAlign: "center", lineHeight: 1.3 }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{d.name}</div>
          <div style={{ marginTop: 2 }}>
            {d.intake_skin_level ? (
              <Tag
                color={SKIN_TAG_COLOR[d.intake_skin_level] || "default"}
                style={{ margin: 0, fontSize: 10, lineHeight: "15px", padding: "0 4px" }}
              >
                {SKIN_TAG_TEXT[d.intake_skin_level] || d.intake_skin_level}
              </Tag>
            ) : (
              <Text type="secondary" style={{ fontSize: 10 }}>未评</Text>
            )}
          </div>
          {d.imu_start_date && (
            <div style={{ fontSize: 10, color: "#8c8c8c", marginTop: 1 }}>
              {dayjs(d.imu_start_date).format("M.D")}入组
            </div>
          )}
        </div>
      ),
      key: `dog_${d.id}`,
      width: 110,
      align: "center" as const,
      render: (_: unknown, ev: CareLogEvent) => {
        const entry = ev.entries?.[String(d.id)];
        const done = Boolean(entry?.done);
        const noteText = (entry?.note || "").trim();
        const key = `${ev.id}-${d.id}`;
        const busy = togglingKey === key;
        const isVet = !done && noteText.includes("医院");
        const pill = (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              minWidth: 54,
              maxWidth: 102,
              minHeight: 26,
              padding: "2px 7px",
              borderRadius: 5,
              cursor: canEdit ? "pointer" : "default",
              opacity: busy ? 0.5 : 1,
              fontSize: noteText && !done ? 11 : 12,
              fontWeight: done ? 600 : noteText ? 500 : 400,
              background: done
                ? "rgba(82,196,26,0.16)"
                : isVet
                  ? "rgba(250,173,20,0.14)"
                  : noteText
                    ? "rgba(255,255,255,0.06)"
                    : "transparent",
              border: done
                ? "1px solid rgba(82,196,26,0.45)"
                : isVet
                  ? "1px solid rgba(250,173,20,0.45)"
                  : noteText
                    ? "1px solid rgba(255,255,255,0.16)"
                    : "1px dashed rgba(140,140,140,0.25)",
              color: done
                ? "#52c41a"
                : isVet
                  ? "#ffc53d"
                  : noteText
                    ? "rgba(255,255,255,0.68)"
                    : "rgba(140,140,140,0.5)",
              userSelect: "none",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              transition: "all 0.15s",
            }}
          >
            {done ? (
              <Space size={3}>
                <CheckOutlined style={{ fontSize: 11 }} />
                <span>{noteText ? `是·${noteText}` : "是"}</span>
              </Space>
            ) : noteText ? (
              noteText
            ) : (
              "—"
            )}
          </div>
        );

        if (!canEdit) {
          return noteText ? <Tooltip title={noteText}>{pill}</Tooltip> : pill;
        }

        return (
          <Popover
            trigger="click"
            open={openCell === key}
            onOpenChange={(v) => {
              setOpenCell(v ? key : null);
              if (v) setCellNote(noteText);
            }}
            content={
              <div style={{ width: 210 }}>
                <Space size={[6, 6]} wrap style={{ marginBottom: 8 }}>
                  <Tag
                    color="green"
                    style={{ cursor: "pointer", margin: 0 }}
                    onClick={() => void handleSetCell(ev, d, true, "")}
                  >
                    ✓ 是
                  </Tag>
                  <Tag
                    color="gold"
                    style={{ cursor: "pointer", margin: 0 }}
                    onClick={() => void handleSetCell(ev, d, false, "宠物医院治疗")}
                  >
                    宠物医院治疗
                  </Tag>
                  <Tag
                    style={{ cursor: "pointer", margin: 0 }}
                    onClick={() => void handleSetCell(ev, d, false, "未入库")}
                  >
                    未入库
                  </Tag>
                  <Tag
                    style={{ cursor: "pointer", margin: 0 }}
                    onClick={() => void handleSetCell(ev, d, false, "")}
                  >
                    — 清空
                  </Tag>
                </Space>
                <Space.Compact size="small" style={{ width: "100%" }}>
                  <Input
                    value={cellNote}
                    onChange={(e) => setCellNote(e.target.value)}
                    placeholder="自定义状态/说明"
                    onPressEnter={() => void handleSetCell(ev, d, false, cellNote.trim())}
                  />
                  <Button
                    type="primary"
                    onClick={() => void handleSetCell(ev, d, false, cellNote.trim())}
                  >
                    保存
                  </Button>
                </Space.Compact>
              </div>
            }
          >
            {pill}
          </Popover>
        );
      },
    })),
    ...(canEdit
      ? [
          {
            title: "操作",
            key: "op",
            width: 84,
            align: "center" as const,
            render: (_: unknown, r: CareLogEvent) => (
              <Space size={4}>
                <Tooltip title="编辑事项">
                  <Button type="text" size="small" icon={<EditOutlined />} onClick={() => openEdit(r)} />
                </Tooltip>
                <Popconfirm title={`删除「${r.date_label} ${r.title}」？`} onConfirm={() => void handleDelete(r.id)}>
                  <Button type="text" size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              </Space>
            ),
          },
        ]
      : []),
  ];

  const siteCounts = data?.site_counts ?? {};

  return (
    <div>
      <Tabs
        size="small"
        type="card"
        activeKey={site}
        onChange={(k) => {
          setSite(k);
          setCatFilter("all");
        }}
        style={{ marginBottom: 12 }}
        items={sites.map((s) => ({
          key: s,
          label: (
            <Space size={6}>
              <span>{siteLabel(s)}</span>
              <Tag style={{ margin: 0, fontSize: 11, lineHeight: "16px", padding: "0 5px" }}>
                {siteCounts[s] ?? 0}
              </Tag>
            </Space>
          ),
        }))}
      />
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 12,
        }}
      >
        <Space size={8} wrap>
          <Select
            size="middle"
            style={{ width: 124 }}
            value={catFilter}
            onChange={setCatFilter}
            options={[
              { value: "all", label: "全部类别" },
              ...CARE_CATEGORIES.map((c) => ({ value: c, label: c })),
            ]}
          />
          <Text type="secondary" style={{ fontSize: 12 }}>
            共 {events.length} 条记录 · {dogs.length} 只狗
          </Text>
        </Space>
        {canEdit && (
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            新增护理记录
          </Button>
        )}
      </div>

      <Table
        rowKey="id"
        loading={isLoading}
        dataSource={events}
        columns={columns}
        size="small"
        bordered
        pagination={false}
        scroll={{ x: "max-content" }}
        locale={{ emptyText: <Empty description={`${siteLabel(site)} 暂无护理/治疗记录`} /> }}
      />

      <div style={{ marginTop: 8, fontSize: 12, color: "#8c8c8c" }}>
        注：表头皮肤等级按狗档案「入库皮肤评估」自动带出；{canEdit ? "点击任意单元格可快捷标记「✓ 是 / 宠物医院治疗 / 未入库」或填写自定义说明。" : "当前账号为只读权限。"}
      </div>

      <Modal
        open={modalOpen}
        title={editing ? "编辑护理/治疗记录" : `新增护理/治疗记录 · ${siteLabel(site)}`}
        onCancel={() => setModalOpen(false)}
        onOk={() => void handleSubmit()}
        confirmLoading={saving}
        destroyOnClose
        width={540}
      >
        <Form form={form} layout="vertical" style={{ marginTop: 12 }}>
          {!editing && (
            <div style={{ marginBottom: 12 }}>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 6 }}>
                快捷模板（点一下自动填充）：
              </Text>
              <Space size={[6, 6]} wrap>
                {QUICK_TEMPLATES.map((tpl) => (
                  <Tag
                    key={tpl.title}
                    color={CAT_COLOR[tpl.category]}
                    style={{ cursor: "pointer", margin: 0 }}
                    onClick={() => form.setFieldsValue({ category: tpl.category, title: tpl.title })}
                  >
                    + {tpl.title}
                  </Tag>
                ))}
              </Space>
            </div>
          )}

          <Space size={12} style={{ width: "100%" }} align="start">
            <Form.Item name="event_date" label="执行日期" style={{ width: 170, marginBottom: 12 }}>
              <DatePicker
                allowClear
                placeholder="不确定可留空"
                style={{ width: "100%" }}
                onChange={(d) => {
                  if (d) form.setFieldValue("date_label", d.format("M.D"));
                }}
              />
            </Form.Item>
            <Form.Item
              name="date_label"
              label="显示日期文案"
              tooltip="留空则自动显示如 12.7；可填如「11.23左右」「不确定时间」"
              style={{ width: 150, marginBottom: 12 }}
            >
              <Input placeholder="如 12.7 / 不确定时间" />
            </Form.Item>
            <Form.Item name="category" label="类别" style={{ width: 140, marginBottom: 12 }}>
              <Select options={CARE_CATEGORIES.map((c) => ({ value: c, label: c }))} />
            </Form.Item>
          </Space>

          <Form.Item name="title" label="具体事项" rules={[{ required: true, message: "请填写具体事项" }]}>
            <Input placeholder="如：药浴（双甲米+碘伏+妇炎洁） / 注射头孢 / 驱虫" />
          </Form.Item>

          <Form.Item name="note" label="补充说明（可选）">
            <Input.TextArea rows={2} placeholder="剂量、药物批次或观察备注" />
          </Form.Item>

          {!editing && dogs.length > 0 && (
            <Form.Item
              name="dog_ids"
              label={
                <Space size={8}>
                  <span>参与的狗</span>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: "auto" }}
                    onClick={() => form.setFieldValue("dog_ids", dogs.map((d) => d.id))}
                  >
                    全选
                  </Button>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: "auto" }}
                    onClick={() => form.setFieldValue("dog_ids", [])}
                  >
                    清空
                  </Button>
                </Space>
              }
            >
              <Checkbox.Group style={{ width: "100%" }}>
                <Space size={[10, 6]} wrap>
                  {dogs.map((d) => (
                    <Checkbox key={d.id} value={d.id}>
                      {d.name}
                      {d.intake_skin_level ? ` (${d.intake_skin_level})` : ""}
                    </Checkbox>
                  ))}
                </Space>
              </Checkbox.Group>
            </Form.Item>
          )}
        </Form>
      </Modal>
    </div>
  );
}

/** 单只狗展开行里展示的护理时间线 */
export function DogCareTimeline({ dogId }: { dogId: number }) {
  const { data } = useQuery({
    queryKey: ["dog-care-timeline", dogId],
    queryFn: () => listDogCareLogs(dogId),
  });
  if (!data || data.length === 0) return null;
  return (
    <div style={{ marginBottom: 12 }}>
      <Text strong style={{ fontSize: 12 }}>
        护理 / 治疗记录（共 {data.length} 次）
      </Text>
      <div style={{ marginTop: 6 }}>
        <Space size={[6, 6]} wrap>
          {data.map((item) => (
            <Tooltip key={item.event_id} title={item.note || item.title}>
              <Tag color={CAT_COLOR[item.category || "其他"] || "default"} style={{ margin: 0, fontSize: 11 }}>
                {item.date_label} · {item.title}
              </Tag>
            </Tooltip>
          ))}
        </Space>
      </div>
    </div>
  );
}
