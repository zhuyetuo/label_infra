import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import {
  CloudDownloadOutlined,
  DeleteOutlined,
  PlusOutlined,
  ReloadOutlined,
} from "@ant-design/icons";
import {
  createEdgeDelivery,
  deleteEdgeDelivery,
  downloadArchivedEdgeBundle,
  downloadEdgeBundle,
  listEdgeDeliveries,
  updateEdgeDelivery,
  type EdgeDeliveryRecord,
  type ModelVersion,
} from "@/api/training";

const { Text } = Typography;

const MODEL_TYPE_META: Record<string, { label: string; color: string }> = {
  cnn: { label: "1D-CNN", color: "blue" },
  rf: { label: "RF 随机森林", color: "green" },
  xgb: { label: "XGBoost", color: "purple" },
};

const STATUS_META: Record<string, { label: string; color: string }> = {
  delivered: { label: "✅ 已发刘工", color: "green" },
  baseline: { label: "📌 对照基准", color: "purple" },
  archived: { label: "📦 仅归档", color: "blue" },
  superseded: { label: "🗄️ 已替代", color: "default" },
};

interface Props {
  versions: ModelVersion[];
}

export default function EdgeDeliveryLedger({ versions }: Props) {
  const [rows, setRows] = useState<EdgeDeliveryRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [editingSummary, setEditingSummary] = useState<Record<string, string>>({});
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addForm] = Form.useForm();

  const load = async () => {
    setLoading(true);
    try {
      const data = await listEdgeDeliveries();
      setRows(data || []);
      const m: Record<string, string> = {};
      for (const r of data || []) m[r.id] = r.summary || "";
      setEditingSummary(m);
    } catch (e) {
      message.error(`加载端侧交付台账失败：${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const filtered = useMemo(() => {
    return rows.filter((r) => {
      if (typeFilter !== "all" && r.model_type !== typeFilter) return false;
      if (statusFilter !== "all" && r.status !== statusFilter) return false;
      return true;
    });
  }, [rows, typeFilter, statusFilter]);

  const counts = useMemo(() => {
    const delivered = rows.filter((r) => r.status === "delivered");
    return {
      totalDelivered: delivered.length,
      cnnDelivered: delivered.filter((r) => r.model_type === "cnn").length,
      rfDelivered: delivered.filter((r) => r.model_type === "rf").length,
      xgbDelivered: delivered.filter((r) => r.model_type === "xgb").length,
    };
  }, [rows]);

  const handleStatusChange = async (id: string, status: string) => {
    try {
      await updateEdgeDelivery(id, { status });
      setRows((prev) => prev.map((r) => (r.id === id ? { ...r, status } : r)));
      message.success("状态已更新");
    } catch (e) {
      message.error(`更新失败：${String(e)}`);
    }
  };

  const handleSaveSummary = async (id: string) => {
    try {
      await updateEdgeDelivery(id, { summary: editingSummary[id] ?? "" });
      setRows((prev) => prev.map((r) => (r.id === id ? { ...r, summary: editingSummary[id] ?? "" } : r)));
      message.success("说明已保存");
    } catch (e) {
      message.error(`保存失败：${String(e)}`);
    }
  };

  const handleDownload = async (r: EdgeDeliveryRecord) => {
    setDownloadingId(r.id);
    try {
      if (r.has_archive && r.filename) {
        await downloadArchivedEdgeBundle(r.version_id, r.filename);
      } else {
        const d = new Date();
        const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
        const fn = `edge_${r.model_type}_train${r.algo_job_id}_v${r.version_id}_${r.kind}_${stamp}.zip`;
        message.info("历史原包未落盘归档，正在基于该训练版本重新打包（约十几秒）...", 5);
        await downloadEdgeBundle(r.version_id, fn, (r.kind === "src" ? "src" : "lib"));
        void load();
      }
    } catch (e) {
      message.error(`下载失败：${String(e)}`);
    } finally {
      setDownloadingId(null);
    }
  };

  const handleAdd = async (vals: {
    version_id: number;
    status: string;
    recipient: string;
    summary: string;
    kind: string;
  }) => {
    const v = versions.find((x) => x.id === vals.version_id);
    try {
      await createEdgeDelivery({
        version_id: vals.version_id,
        algo_job_id: v?.algo_job_id ?? vals.version_id,
        model_type: v?.model_type || "cnn",
        kind: vals.kind || "lib",
        status: vals.status,
        recipient: vals.recipient,
        summary: vals.summary,
      });
      message.success("已登记到端侧交付台账");
      setAddOpen(false);
      addForm.resetFields();
      void load();
    } catch (e) {
      message.error(`登记失败：${String(e)}`);
    }
  };

  const doneVersions = useMemo(
    () => versions.filter((v) => v.status === "done" && ["cnn", "rf", "xgb"].includes(v.model_type)),
    [versions],
  );

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <Alert
        type="info"
        showIcon
        message="端侧交付总台账：集中记录所有交付给嵌入式（刘工）及作为对比基准的 RF / XGB / 1D-CNN 版本。每次在「训练记录」导出端侧包都会自动带年月日时分归档到这里，以后想找回任意一版 RF、XGB 或 CNN 改进发包都不会乱。"
      />

      <Card size="small">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <Space size={8} wrap>
            <Tag color="green" style={{ fontSize: 12, padding: "2px 8px" }}>
              已交付刘工：{counts.totalDelivered} 版
            </Tag>
            <Tag color="blue" style={{ fontSize: 12, padding: "2px 8px" }}>
              1D-CNN：{counts.cnnDelivered} 版
            </Tag>
            <Tag color="cyan" style={{ fontSize: 12, padding: "2px 8px" }}>
              RF 随机森林：{counts.rfDelivered} 版
            </Tag>
            <Tag color="purple" style={{ fontSize: 12, padding: "2px 8px" }}>
              XGBoost：{counts.xgbDelivered} 版
            </Tag>
          </Space>

          <Space size={8} wrap>
            <Segmented
              size="small"
              value={typeFilter}
              onChange={(v) => setTypeFilter(String(v))}
              options={[
                { label: "全部路线", value: "all" },
                { label: "1D-CNN", value: "cnn" },
                { label: "RF 随机森林", value: "rf" },
                { label: "XGBoost", value: "xgb" },
              ]}
            />
            <Select
              size="small"
              style={{ width: 125 }}
              value={statusFilter}
              onChange={setStatusFilter}
              options={[
                { label: "全部状态", value: "all" },
                { label: "✅ 已发刘工", value: "delivered" },
                { label: "📌 对照基准", value: "baseline" },
                { label: "📦 仅归档", value: "archived" },
                { label: "🗄️ 已替代", value: "superseded" },
              ]}
            />
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
              刷新
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => {
                addForm.setFieldsValue({ status: "delivered", recipient: "刘工（嵌入式）", kind: "lib" });
                setAddOpen(true);
              }}
            >
              登记交付
            </Button>
          </Space>
        </div>
      </Card>

      <Table
        rowKey="id"
        size="small"
        loading={loading}
        pagination={false}
        dataSource={filtered}
        columns={[
          {
            title: "交付 / 导出时间",
            dataIndex: "delivered_at",
            width: 140,
            render: (v: string) => <Text style={{ fontSize: 12 }}>{v}</Text>,
          },
          {
            title: "算法路线",
            dataIndex: "model_type",
            width: 105,
            render: (t: string) => {
              const m = MODEL_TYPE_META[t] || { label: t.toUpperCase(), color: "default" };
              return <Tag color={m.color} style={{ margin: 0 }}>{m.label}</Tag>;
            },
          },
          {
            title: "训练版本",
            width: 120,
            render: (_: unknown, r: EdgeDeliveryRecord) => (
              <div>
                <Text strong style={{ fontSize: 13 }}>v{r.version_id}</Text>
                <Text type="secondary" style={{ fontSize: 11, marginLeft: 4 }}>train{r.algo_job_id}</Text>
              </div>
            ),
          },
          {
            title: "交付状态",
            width: 125,
            render: (_: unknown, r: EdgeDeliveryRecord) => (
              <Select
                size="small"
                style={{ width: 115 }}
                value={r.status}
                onChange={(val) => void handleStatusChange(r.id, val)}
                options={Object.entries(STATUS_META).map(([k, v]) => ({ label: v.label, value: k }))}
              />
            ),
          },
          {
            title: "包文件 / 大小",
            width: 245,
            render: (_: unknown, r: EdgeDeliveryRecord) => (
              <div>
                <div style={{ fontSize: 12, fontWeight: 500, wordBreak: "break-all" }}>
                  {r.filename || <Text type="secondary">（未留原包文件名）</Text>}
                </div>
                <Space size={6} style={{ marginTop: 2 }}>
                  <Tag style={{ margin: 0, fontSize: 10 }}>{r.kind === "lib" ? "保密编译库" : "源码包"}</Tag>
                  {r.size_bytes > 0 && (
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      {(r.size_bytes / 1024).toFixed(1)} KB
                    </Text>
                  )}
                  {r.has_archive && (
                    <Tag color="green" style={{ margin: 0, fontSize: 10 }}>原包已归档</Tag>
                  )}
                </Space>
              </div>
            ),
          },
          {
            title: "改动要点 / 指标备注（可直接修改保存）",
            render: (_: unknown, r: EdgeDeliveryRecord) => (
              <Space.Compact size="small" style={{ width: "100%" }}>
                <Input
                  value={editingSummary[r.id] ?? ""}
                  onChange={(e) => setEditingSummary((prev) => ({ ...prev, [r.id]: e.target.value }))}
                  placeholder="记录核心改动、实测准确率或发给谁..."
                />
                <Button
                  disabled={(editingSummary[r.id] ?? "") === (r.summary || "")}
                  onClick={() => void handleSaveSummary(r.id)}
                >
                  保存
                </Button>
              </Space.Compact>
            ),
          },
          {
            title: "操作",
            width: 135,
            render: (_: unknown, r: EdgeDeliveryRecord) => (
              <Space size={4}>
                <Tooltip title={r.has_archive ? "秒速下载当时归档的原版 zip" : "基于该训练版本重新打包下载（带今日时间戳）"}>
                  <Button
                    size="small"
                    type={r.has_archive ? "primary" : "default"}
                    icon={<CloudDownloadOutlined />}
                    loading={downloadingId === r.id}
                    onClick={() => void handleDownload(r)}
                  >
                    {r.has_archive ? "下原包" : "重打包"}
                  </Button>
                </Tooltip>
                <Popconfirm
                  title="删除这条台账记录？（不影响训练记录和已归档文件）"
                  onConfirm={async () => {
                    await deleteEdgeDelivery(r.id);
                    message.success("已删除");
                    void load();
                  }}
                >
                  <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              </Space>
            ),
          },
        ]}
      />

      <Modal
        title="登记端侧交付 / 基准版本"
        open={addOpen}
        onCancel={() => setAddOpen(false)}
        footer={null}
      >
        <Form form={addForm} layout="vertical" onFinish={(v) => void handleAdd(v)}>
          <Form.Item name="version_id" label="关联训练版本" rules={[{ required: true, message: "请选择训练版本" }]}>
            <Select
              showSearch
              optionFilterProp="label"
              placeholder="选择 RF / XGB / CNN 训练版本..."
              options={doneVersions.map((v) => ({
                value: v.id,
                label: `#${v.id} (train${v.algo_job_id}) · ${(v.model_type || "").toUpperCase()} · ${(v.note || v.created_at || "").slice(0, 40)}`,
              }))}
            />
          </Form.Item>
          <Space size={12} style={{ width: "100%" }}>
            <Form.Item name="status" label="交付状态" rules={[{ required: true }]} style={{ width: 160 }}>
              <Select options={Object.entries(STATUS_META).map(([k, v]) => ({ label: v.label, value: k }))} />
            </Form.Item>
            <Form.Item name="kind" label="包类型" rules={[{ required: true }]} style={{ width: 140 }}>
              <Select
                options={[
                  { label: "保密编译库 (lib)", value: "lib" },
                  { label: "源码包 (src)", value: "src" },
                ]}
              />
            </Form.Item>
            <Form.Item name="recipient" label="交付对象" style={{ flex: 1 }}>
              <Input placeholder="例如：刘工（嵌入式）" />
            </Form.Item>
          </Space>
          <Form.Item name="summary" label="版本改动与指标说明" rules={[{ required: true, message: "请填写说明" }]}>
            <Input.TextArea rows={3} placeholder="例：基于 #78 XGBoost 加了静止门控，24.05Hz 实测 91%，发刘工对比功耗..." />
          </Form.Item>
          <Button type="primary" htmlType="submit" block>
            保存到端侧交付台账
          </Button>
        </Form>
      </Modal>
    </Space>
  );
}
