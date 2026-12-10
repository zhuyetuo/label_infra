import { useThemeStore } from "@/stores/themeStore";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Card, Checkbox, Collapse, Empty, Image, Modal, Segmented, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography, message } from "antd";
import { useQuery } from "@tanstack/react-query";
import { getMaterialPhotoToken, getMaterialPhotoTokens, listMaterialPhotos, thumbUrl, listPhotoFlags, listPhotoRatings, materialPhotoUrl, putPhotoRating, type Album, type MaterialPhoto } from "@/api/material";
import SkinRatingBar, { SKIN_GRADES } from "@/components/SkinRatingBar";
import { FlagButton, FlagSummaryButton, flagKey } from "@/components/PhotoFlags";
import { useAuthStore } from "@/stores/authStore";
import { getSavedText, saveText } from "@/utils/persistedSize";
import { TrendChart } from "@/components/TrackingCharts";
import type { TrackingRow } from "@/api/skin";

// 素材库相册只读浏览：按 日期目录 > 狗 折叠，缩略图网格，点开大图（antd Image 预览，
// 同一只狗同一天的照片可以左右翻）。皮肤评估页的「皮肤照片」用；牙齿识别页有自己带
// 检测结果的版本（Tooth.tsx）。

export default function PhotoGallery({ album, hint, filterDate, filterDog, rating }: {
  album: Album; hint?: string; filterDate?: string; filterDog?: string;
  /** 每只狗标题栏上挂评级条（S0 / S1 / S2 / 看不清），兽医 / 实习生看图评级用 */
  rating?: boolean;
}) {
  const isDark = useThemeStore((s) => s.mode === "dark");
  const { data: raw, isLoading, error } = useQuery({ queryKey: ["material-photos", album], queryFn: () => listMaterialPhotos(album) });
  const userId = useAuthStore((s) => s.userInfo?.id);
  const role = useAuthStore((s) => s.userInfo?.role);
  // 管理员看得到所有人的评级（后端也只给管理员返回别人的），用来对一致性、看实习生评得准不准
  const isAdmin = role === "admin" || role === "super_admin";
  const { data: ratings, refetch: refetchRatings } = useQuery({
    queryKey: ["photo-ratings", album], queryFn: () => listPhotoRatings(album), enabled: !!rating,
  });
  const ratingsOf = (folder: string, dogName: string) =>
    (ratings ?? []).filter((r) => r.folder === folder && r.dog_folder === dogName);
  const toggleEvidence = async (folder: string, dogName: string, filename: string) => {
    const mine = ratingsOf(folder, dogName).find((r) => r.user_id === userId);
    const cur = new Set(mine?.evidence_photos ?? []);
    const adding = !cur.has(filename);
    if (adding) cur.add(filename);
    else cur.delete(filename);
    const nextGrade = mine?.grade && mine.grade !== "S0" ? mine.grade : "S1";
    await putPhotoRating(album, {
      folder,
      dog_folder: dogName,
      grade: nextGrade,
      note: mine?.note ?? null,
      evidence_photos: Array.from(cur),
    });
    refetchRatings();
    if (adding && (!mine || mine.grade === "S0")) {
      message.success(`${dogName}：已标为异常依据图（自动设为 S1，可在上方改 S2）`);
    }
  };
  const evidenceByOthers = (folder: string, dogName: string, filename: string) =>
    ratingsOf(folder, dogName).filter((r) => r.user_id !== userId && (r.evidence_photos ?? []).includes(filename));
  // 我评过的 (日期目录, 狗)：一只狗一天的那十几张照片算「一次评估」，进度按次数算比按张数直观
  const mineDone = useMemo(
    () => new Set((ratings ?? []).filter((r) => r.user_id === userId).map((r) => `${r.folder}\u0000${r.dog_folder}`)),
    [ratings, userId]
  );
  const isMine = (folder: string, dogName: string) => mineDone.has(`${folder}\u0000${dogName}`);
  const [onlyTodo, setOnlyTodo] = useState(false);
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [viewMode, setViewMode] = useState<"heatmap" | "list">(() =>
    getSavedText("smart-label:photos-view-mode", "heatmap") === "list" ? "list" : "heatmap"
  );
  const [selectedCell, setSelectedCell] = useState<{ folder: string; dog: string } | null>(null);
  const [compareFolder, setCompareFolder] = useState<string | null>(null);
  const [syncScroll, setSyncScroll] = useState(true);
  const [pairMode, setPairMode] = useState(false);
  const [pairIdx, setPairIdx] = useState(0);
  const leftPaneRef = useRef<HTMLDivElement | null>(null);
  const rightPaneRef = useRef<HTMLDivElement | null>(null);
  const scrollLockRef = useRef<"left" | "right" | null>(null);
  const [heatMonth, setHeatMonth] = useState<string>("all");
  // 按评的档筛：S0 / S1 / S2 / 看不清 / 还没人评；可以只看某个人评的（管理员才看得到别人的）
  const [gradeF, setGradeF] = useState<string[]>([]);
  const [raterF, setRaterF] = useState<number | undefined>(undefined);
  const raterInitRef = useRef(false);
  const gradeMatch = (folder: string, dogName: string) => {
    if (!gradeF.length) return true;
    const rs = ratingsOf(folder, dogName).filter((r) => raterF == null || r.user_id === raterF);
    if (!rs.length) return gradeF.includes("none");
    return rs.some((r) => gradeF.includes(r.grade));
  };
  const raters = useMemo(() => {
    const m = new Map<number, string>();
    for (const r of ratings ?? []) m.set(r.user_id, r.user_name);
    return [...m.entries()].map(([value, label]) => ({ value, label }));
  }, [ratings]);
  // 几个人评的档不一样（看不清不算）
  const isDiff = (folder: string, dogName: string) =>
    new Set(ratingsOf(folder, dogName).map((r) => r.grade).filter((g) => g !== "unsure")).size > 1;
  // 来源（视频问诊 / 雷喏斯达 / 博朗旺…）和狗：几个地方很多天混在一起没法看，先按来源分开。
  // 从外面带了日期/狗进来（每日跟踪表里点「N 张」）时不显示这两个筛选，只看那一格
  const pinned = !!(filterDate || filterDog);
  const sourceKey = `smart-label:photos-source:${album}`;
  const [source, setSourceState] = useState(() => getSavedText(sourceKey, "all"));
  const setSource = (k: string) => { setSourceState(k); saveText(sourceKey, k); setDog(undefined); };
  const [dog, setDog] = useState<string | undefined>(undefined);
  const sources = raw?.sources ?? [];
  // 记住的来源这次没扫到（比如那个狗场目录改名了）→ 回到全部，别停在空页上
  const curSource = source === "all" || sources.some((s) => s.source === source) ? source : "all";
  useEffect(() => {
    if (raterInitRef.current || !isAdmin || !raters.length) return;
    const vet = raters.find((r) => String(r.label).includes("刘雪飞"));
    if (vet) {
      setRaterF(vet.value);
    }
    raterInitRef.current = true;
  }, [isAdmin, raters]);
  const inSource = useMemo(
    () => (raw?.folders ?? []).filter((f) => curSource === "all" || f.source === curSource),
    [raw, curSource]
  );
  const dogNames = useMemo(() => [...new Set(inSource.flatMap((f) => f.dogs.map((d) => d.name)))].sort(), [inSource]);
  const data = useMemo(() => {
    if (!raw) return raw;
    const wantDate = filterDate, wantDog = filterDog ?? (pinned ? undefined : dog);
    const base = pinned ? raw.folders : inSource;
    const folders = base
      // 按解析出来的日期比：狗场那几棵树的目录名开头是树名，按前 10 个字符比永远对不上
      .filter((f) => !wantDate || f.date === wantDate)
      .map((f) => ({ ...f, dogs: f.dogs.filter((d) => (!wantDog || d.name === wantDog) && !(onlyTodo && isMine(f.folder, d.name)) && !(onlyDiff && !isDiff(f.folder, d.name)) && gradeMatch(f.folder, d.name)) }))
      .filter((f) => f.dogs.length > 0);
    return { ...raw, folders };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raw, inSource, filterDate, filterDog, dog, pinned, onlyTodo, onlyDiff, mineDone, ratings, gradeF, raterF]);
  // 评级趋势：一只狗一条线，横轴是照片日期，纵轴 S0 / S1 / S2。
  // 选了「谁评的」就只画那个人的；没选：兽医评过的以兽医为准，没有就取几个人里最多的那个档（一样多取重的）
  const trendRows = useMemo(() => {
    if (!rating) return [];
    const order = ["S0", "S1", "S2"];
    const pick = (rs: { grade: string }[]) => {
      const n = new Map<string, number>();
      for (const r of rs) if (order.includes(r.grade)) n.set(r.grade, (n.get(r.grade) ?? 0) + 1);
      let best: string | null = null;
      for (const g of order) if ((n.get(g) ?? 0) > 0 && (best == null || (n.get(g) ?? 0) >= (n.get(best) ?? 0))) best = g;
      return best;
    };
    const wantDog = filterDog ?? (pinned ? undefined : dog);
    const out: TrackingRow[] = [];
    for (const f of inSource) {
      if (!f.date) continue;
      for (const d of f.dogs) {
        if (wantDog && d.name !== wantDog) continue;
        let rs = ratingsOf(f.folder, d.name);
        if (raterF != null) rs = rs.filter((r) => r.user_id === raterF);
        const vet = rs.filter((r) => r.is_vet);
        const g = pick(vet.length ? vet : rs);
        if (g) out.push({ date: f.date, dog_name: d.name, photo_grade: g, photo_grade_vet: null } as unknown as TrackingRow);
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rating, inSource, ratings, raterF, dog, filterDog, pinned]);
  const [trendOpen, setTrendOpen] = useState(() => getSavedText("smart-label:photos-trend-open", "1") === "1");

  // 管理员：当前来源里每个评级人评了多少、各档几次、跟别人不一致几次
  const raterStats = useMemo(() => {
    if (!isAdmin || !rating) return null;
    const groups = inSource.flatMap((f) => f.dogs.map((d) => ({ folder: f.folder, dog: d.name })));
    const inGroup = new Set(groups.map((g) => `${g.folder}\u0000${g.dog}`));
    const rs = (ratings ?? []).filter((r) => inGroup.has(`${r.folder}\u0000${r.dog_folder}`));
    const by = new Map<number, { user_id: number; name: string; role: string; n: number; grades: Record<string, number>; diff: number }>();
    for (const r of rs) {
      const u = by.get(r.user_id) ?? { user_id: r.user_id, name: r.user_name, role: r.user_role, n: 0, grades: {}, diff: 0 };
      u.n += 1;
      u.grades[r.grade] = (u.grades[r.grade] ?? 0) + 1;
      if (r.grade !== "unsure" && ratingsOf(r.folder, r.dog_folder).some((o) => o.user_id !== r.user_id && o.grade !== "unsure" && o.grade !== r.grade)) u.diff += 1;
      by.set(r.user_id, u);
    }
    let multi = 0, diff = 0;
    for (const g of groups) {
      if (new Set(ratingsOf(g.folder, g.dog).map((r) => r.user_id)).size >= 2) multi += 1;
      if (isDiff(g.folder, g.dog)) diff += 1;
    }
    return { total: groups.length, users: [...by.values()].sort((a, b) => b.n - a.n), multi, diff };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, rating, inSource, ratings]);
  // 每个来源：几次评估（日期×狗）、我评了几次、多少张
  const countOf = (src: string) => {
    let n = 0, done = 0, photos = 0;
    for (const f of raw?.folders ?? []) {
      if (src !== "all" && f.source !== src) continue;
      for (const d of f.dogs) {
        n += 1; photos += d.photos.length;
        if (isMine(f.folder, d.name)) done += 1;
      }
    }
    return { n, done, photos };
  };
  const tabLabel = (name: string, src: string) => {
    const c = countOf(src);
    return rating ? `${name} 我已评 ${c.done}/${c.n} 次` : `${name} ${c.n} 次 · ${c.photos} 张`;
  };
  const [urls, setUrls] = useState<Record<string, string>>({});
  // 单张照片的拍摄问题标记（模糊 / 太暗…），评级模式下才有
  const { data: flagData, refetch: refetchFlags } = useQuery({
    queryKey: ["photo-flags", album], queryFn: () => listPhotoFlags(album), enabled: !!rating,
  });
  const flagMap = useMemo(() => new Map((flagData?.flags ?? []).map((f) => [flagKey(f.folder, f.dog_folder, f.filename), f])), [flagData]);
  const [preview, setPreview] = useState<{ open: boolean; current: number }>({ open: false, current: 0 });

  // 带上狗名，弹窗标题里能看出翻到哪只狗了；顺序 = 页面上的顺序（日期 > 狗 > 文件名）
  const allPhotos = useMemo(
    () => (data?.folders ?? []).flatMap((f) => f.dogs.flatMap((d) => d.photos.map((p) => ({ ...p, dog: d.name, folder: f.folder })))),
    [data]
  );

  useEffect(() => {
    // 缩略图要带路径签名 token，8 个一组换，几百张几秒钟
    const missing = allPhotos.filter((p) => !urls[p.rel_path]).map((p) => p.rel_path);
    if (!missing.length) return;
    let cancelled = false;
    (async () => {
      // 一批一个请求拿凭证（原来一张一个请求、8 个一组排队）；老后端没有批量接口时退回一张张拿
      for (let i = 0; i < missing.length; i += 300) {
        const chunk = missing.slice(i, i + 300);
        let tokens: Record<string, string> = {};
        try {
          tokens = await getMaterialPhotoTokens(album, chunk);
        } catch {
          const got = await Promise.all(chunk.map((p) => getMaterialPhotoToken(album, p).catch(() => null)));
          chunk.forEach((p, j) => { if (got[j]) tokens[p] = got[j]!.token; });
        }
        if (cancelled) return;
        const next: Record<string, string> = {};
        chunk.forEach((p) => { if (tokens[p]) next[p] = materialPhotoUrl(album, p, tokens[p]); });
        setUrls((prev) => ({ ...prev, ...next }));
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allPhotos, album]);
  if (error) {
    return <Alert type="error" showIcon message="照片目录读不到" description={`${(error as Error).message}。确认素材库 NAS 已挂到 /home/toky/alg_material 并在 docker-compose 里挂进了容器。`} />;
  }
  if (isLoading) return <Spin />;

  // 扫到了目录却没出照片的来源：把原因摆出来，不然人只会看到"这个狗场的数据不见了"
  const problems = sources.filter((s) => (curSource === "all" || s.source === curSource) && (s.photos === 0 || s.unclassified > 0));
  const problemAlert = !pinned && problems.length > 0 && (
    <Alert
      type="warning"
      showIcon
      style={{ marginBottom: 12 }}
      message="有照片没显示出来"
      description={
        <div>
          {problems.map((s) => (
            <div key={s.path} style={{ marginBottom: 4 }}>
              <b>{s.source}</b>（{s.path}）：显示 {s.photos} 张
              {s.unclassified > 0 && <>，另有 {s.unclassified} 张分不出是皮肤还是口腔，没放进来。例：{s.examples.map((e) => <code key={e} style={{ marginLeft: 4 }}>{e}</code>)}</>}
              {s.photos === 0 && s.unclassified === 0 && <>，一张都没扫到。目录要按「日期（含8位数字）/ 狗 / 品类 / 照片」放</>}
            </div>
          ))}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            狗场目录里，品类子目录名或照片文件名要带「皮肤 / 瘙痒」或「口腔 / 牙齿」，平台才知道放进哪个相册。
          </Typography.Text>
        </div>
      }
    />
  );
  const filters = !pinned && sources.length > 1 && (
    <>
      <Tabs
        size="small"
        activeKey={curSource}
        onChange={setSource}
        items={[
          { key: "all", label: tabLabel("全部", "all") },
          ...sources.map((s) => ({ key: s.source, label: tabLabel(s.source, s.source) })),
        ]}
      />
      <Space style={{ marginBottom: 12 }}>
        <Select
          allowClear
          showSearch
          size="small"
          style={{ width: 200 }}
          placeholder="全部狗"
          value={dog}
          onChange={setDog}
          options={dogNames.map((n) => ({ value: n, label: n }))}
        />
        {rating && (
          <Checkbox checked={onlyTodo} onChange={(e) => setOnlyTodo(e.target.checked)}>只看我还没评的</Checkbox>
        )}
        {rating && isAdmin && (
          <Checkbox checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)}>只看评得不一样的</Checkbox>
        )}
        {rating && (
          <Select mode="multiple" allowClear placeholder="评的档（全部）" style={{ minWidth: 170 }} value={gradeF} onChange={setGradeF}
            options={[{ value: "S0", label: "S0 正常" }, { value: "S1", label: "S1 轻度" }, { value: "S2", label: "S2 中重度" },
              { value: "unsure", label: "看不清" }, { value: "none", label: "还没人评" }]} />
        )}
        {rating && isAdmin && raters.length > 1 && (
          <Select allowClear placeholder="谁评的（任何人）" style={{ width: 150 }} value={raterF} onChange={setRaterF} options={raters} />
        )}
        {rating && (
          <Segmented
            size="small"
            value={viewMode}
            onChange={(v) => {
              const m = String(v) as "heatmap" | "list";
              setViewMode(m);
              saveText("smart-label:photos-view-mode", m);
            }}
            options={[
              { value: "heatmap", label: "🗓 热力日历" },
              { value: "list", label: "📋 日期列表" },
            ]}
          />
        )}
      </Space>
      {rating && trendRows.length > 0 && (
        <Collapse
          size="small"
          style={{ marginBottom: 12 }}
          activeKey={trendOpen ? ["t"] : []}
          onChange={(k) => {
            const open = (Array.isArray(k) ? k : [k]).includes("t");
            setTrendOpen(open);
            saveText("smart-label:photos-trend-open", open ? "1" : "0");
          }}
          items={[{
            key: "t",
            label: `📈 评级趋势（按照片评的档，${new Set(trendRows.map((r) => r.dog_name)).size} 只狗）`,
            children: (
              <div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  一只狗一条线。{raterF != null ? "只画选中的那个人评的。" : "兽医评过的以兽医为准，没有就取几个人里最多的档（一样多取重的）。"}
                  看不清 / 没评的那天空着。上面选了狗就只画那一只
                </Typography.Text>
                <TrendChart rows={trendRows} metric="photo" height={240} />
              </div>
            ),
          }]}
        />
      )}
      {raterStats && (
        <div style={{ marginBottom: 12 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            评级情况（只有管理员看得到；兽医 / 实习生只看到自己的）：这里一共 {raterStats.total} 次评估，
            {raterStats.multi} 次有两人以上评过，其中 <Typography.Text type={raterStats.diff ? "warning" : "secondary"}>{raterStats.diff} 次评得不一样</Typography.Text>
          </Typography.Text>
          {raterStats.users.length > 0 && (
            <Table size="small" rowKey="user_id" pagination={false} style={{ marginTop: 6, maxWidth: 760 }} dataSource={raterStats.users}
              columns={[
                { title: "评级人", dataIndex: "name" },
                { title: "已评", render: (_: unknown, u) => `${u.n} / ${raterStats.total}` },
                ...SKIN_GRADES.map((g) => ({
                  title: g.label, align: "center" as const,
                  render: (_: unknown, u: { grades: Record<string, number> }) => u.grades[g.value] ?? 0,
                })),
                { title: <Tooltip title="同一只狗同一天，这个人评的档跟其他人至少一个不一样（看不清不算）">跟别人不一样</Tooltip>,
                  render: (_: unknown, u) => (u.diff ? <Typography.Text type="warning">{u.diff}</Typography.Text> : 0) },
              ]} />
          )}
        </div>
      )}
    </>
  );
  if (!data?.folders.length) return <div>{filters}{problemAlert}<Empty description="还没有照片" /></div>;

  // 缩略图只渲染（不带预览），预览统一由外层一个 PreviewGroup 接管，这样整页的图
  // 在放大状态下能一路左右翻，不用关掉再点下一张；工具栏里加两个明显的左右按钮
  const grid = (photos: MaterialPhoto[], large = false, splitCols = false) => (
    <div
      style={
        splitCols
          ? { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }
          : large
            ? { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(290px, 1fr))", gap: 14 }
            : { display: "flex", flexWrap: "wrap", gap: 12 }
      }
    >
      {photos.map((p) => {
        const idx = allPhotos.findIndex((x) => x.rel_path === p.rel_path);
        const ph = allPhotos[idx];
        const mineR = rating && ph ? ratingsOf(ph.folder, ph.dog).find((r) => r.user_id === userId) : undefined;
        const isMyEv = !!(mineR?.evidence_photos ?? []).includes(p.filename);
        const otherEvs = rating && ph ? evidenceByOthers(ph.folder, ph.dog, p.filename) : [];
        const hasFlag = !!(rating && ph && flagMap.has(flagKey(ph.folder, ph.dog, p.filename)));
        const borderCss = isMyEv ? "3px solid #fa541c" : otherEvs.length > 0 ? "2px solid #faad14" : hasFlag ? "3px solid #ff4d4f" : undefined;
        const boxH = splitCols ? 220 : (large ? 240 : 120);
        const thumbW = large ? 720 : 360;
        return (
          <div key={p.rel_path} style={{ width: large ? "100%" : 160, cursor: "pointer", position: "relative" }} onClick={() => urls[p.rel_path] && setPreview({ open: true, current: idx })}>
            {rating && ph && (
              <div style={{ position: "absolute", top: 6, left: 6, zIndex: 2 }} onClick={(e) => { e.stopPropagation(); void toggleEvidence(ph.folder, ph.dog, p.filename); }}>
                <Tooltip title={isMyEv ? "点击取消「异常依据图」标记" : "勾选为 S1/S2 异常判断依据图"}>
                  <Tag color={isMyEv ? "#fa541c" : "default"} style={{ margin: 0, cursor: "pointer", fontSize: large ? 12 : 11, opacity: isMyEv ? 1 : 0.85, padding: large ? "1px 7px" : "0 5px", lineHeight: large ? "20px" : "18px" }}>
                    {isMyEv ? "✓ 异常依据" : "+ 异常图"}
                  </Tag>
                </Tooltip>
              </div>
            )}
            {rating && ph && otherEvs.length > 0 && (
              <div style={{ position: "absolute", bottom: 24, left: 6, zIndex: 2 }}>
                <Tag color="gold" style={{ margin: 0, fontSize: 10, padding: "0 4px", lineHeight: "16px" }}>
                  {otherEvs.map((x) => `${x.user_name}:${x.grade}`).join("/")}
                </Tag>
              </div>
            )}
            {rating && ph && (
              <div style={{ position: "absolute", top: 6, right: 6, zIndex: 2 }}>
                <FlagButton album={album} folder={ph.folder} dog={ph.dog} filename={p.filename}
                  flag={flagMap.get(flagKey(ph.folder, ph.dog, p.filename))} onChanged={() => refetchFlags()} />
              </div>
            )}
            <div style={{ width: "100%", height: boxH, background: "var(--sl-fill2)", borderRadius: 6, overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center",
              boxSizing: "border-box", border: borderCss }}>
              {urls[p.rel_path] ? <img src={thumbUrl(urls[p.rel_path], thumbW)} alt={p.filename} style={{ width: "100%", height: "100%", objectFit: "contain" }} loading="lazy" /> : <Spin size="small" />}
            </div>
            <Typography.Text type="secondary" style={{ fontSize: large ? 12 : 11, display: "block", marginTop: 3 }} ellipsis={{ tooltip: p.filename }}>{p.filename}</Typography.Text>
          </div>
        );
      })}
    </div>
  );

  return (
    <div>
      {filters}
      {problemAlert}
      {rating && (
        <div style={{ marginBottom: 8 }}>
          <FlagSummaryButton album={album} onChanged={() => refetchFlags()}
            flags={(flagData?.flags ?? []).filter((f) => allPhotos.some((p) => p.folder === f.folder))}
            urlOf={(f) => { const ph = allPhotos.find((p) => p.folder === f.folder && p.dog === f.dog_folder && p.filename === f.filename); return ph && urls[ph.rel_path] ? thumbUrl(urls[ph.rel_path]) : undefined; }} />
          <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
            哪张拍得不行（模糊、太暗、没拍到皮肤…），点照片右上角的小旗标出来；汇总里一键复制发给狗场
          </Typography.Text>
        </div>
      )}
      <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
        {hint ?? "照片来自素材库 NAS"} <code>{data.root}</code>，按「日期目录 / 狗」归类，只读；{(() => {
          const n = data.folders.reduce((k, f) => k + f.dogs.length, 0);
          return <>共 <b>{n}</b> 次评估（一只狗一天算一次，每次约 {n ? Math.round(allPhotos.length / n) : 0} 张），{allPhotos.length} 张。</>;
        })()}点图放大，工具栏左右按钮或键盘方向键翻上一张/下一张。
      </Typography.Paragraph>
      <Image.PreviewGroup
        items={allPhotos.map((p) => ({ src: urls[p.rel_path] ?? "", alt: `${p.folder} / ${p.dog} / ${p.filename}` }))}
        preview={{
          visible: preview.open,
          current: preview.current,
          onVisibleChange: (open: boolean) => setPreview((prev) => ({ ...prev, open })),
          onChange: (current: number) => setPreview((prev) => ({ ...prev, current })),
          // 路径放图片最上面（imageRender 里贴一条），工具栏只留"上一张 | 原生按钮 | 下一张"，两个翻页按钮挨着
          // 不能给 originalNode 外面套 div——会破坏 antd 给图片定的最大尺寸，图片撑满整屏；
          // 标签用 fixed 定位单独贴，跟图片布局无关
          imageRender: (originalNode, { current }) => (
            <>
              {originalNode}
              {allPhotos[current] && <ImageCaption text={`${allPhotos[current].folder} / ${allPhotos[current].dog} / ${allPhotos[current].filename}`} />}
            </>
          ),
          toolbarRender: (originalNode, info) => (
            <Space size={8}>
              <Button size="small" disabled={info.current <= 0} onClick={() => info.actions.onActive?.(-1)}>← 上一张</Button>
              {originalNode}
              <Button size="small" disabled={info.current >= info.total - 1} onClick={() => info.actions.onActive?.(1)}>下一张 →</Button>
              {rating && allPhotos[info.current] && (() => {
                const ph = allPhotos[info.current];
                const mineR = ratingsOf(ph.folder, ph.dog).find((r) => r.user_id === userId);
                const isMyEv = !!(mineR?.evidence_photos ?? []).includes(ph.filename);
                return (
                  <>
                    <Button size="small" type={isMyEv ? "primary" : "default"} danger={isMyEv} onClick={() => void toggleEvidence(ph.folder, ph.dog, ph.filename)}>
                      {isMyEv ? "✓ 已标为异常依据图" : "+ 标为异常依据图"}
                    </Button>
                    <FlagButton album={album} folder={ph.folder} dog={ph.dog} filename={ph.filename}
                      flag={flagMap.get(flagKey(ph.folder, ph.dog, ph.filename))} onChanged={() => refetchFlags()} />
                  </>
                );
              })()}
            </Space>
          ),
        }}
      />
      {rating && !pinned && viewMode === "heatmap" ? (() => {
        const GRADE_RANK: Record<string, number> = { S0: 0, S1: 1, S2: 2, unsure: -1 };
        const GRADE_STYLE: Record<string, { bg: string; border: string; color: string; label: string }> = isDark ? {
          S0: { bg: "rgba(82,196,26,0.22)", border: "rgba(82,196,26,0.6)", color: "#95de64", label: "S0" },
          S1: { bg: "rgba(250,173,20,0.24)", border: "rgba(250,173,20,0.65)", color: "#ffd666", label: "S1" },
          S2: { bg: "rgba(255,77,79,0.24)", border: "rgba(255,77,79,0.65)", color: isDark ? "#ff7875" : "#cf1322", label: "S2" },
          unsure: { bg: "rgba(114,46,209,0.22)", border: "rgba(179,127,235,0.55)", color: "#d3adf7", label: "看不清" },
        } : {
          S0: { bg: "#f6ffed", border: "#73d13d", color: "#237804", label: "S0" },
          S1: { bg: "#fffbe6", border: "#faad14", color: "#ad6800", label: "S1" },
          S2: { bg: "#fff1f0", border: "#ff7875", color: "#cf1322", label: "S2" },
          unsure: { bg: "#f9f0ff", border: "#b37feb", color: "#531dab", label: "看不清" },
        };
        const shortDate = (folder: string) => {
          const m = folder.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
          return m ? `${m[2]}.${m[3]}` : folder.slice(-8);
        };
        const fullDate = (folder: string) => {
          const m = folder.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
          return m ? `${m[1]}-${m[2]}-${m[3]}` : folder;
        };
        const monthOf = (folder: string) => {
          const m = folder.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
          return m ? `${m[1]}-${m[2]}` : "其他";
        };
        // 按时间从早到晚排列（左早 → 右新），符合时间轴阅读习惯
        const chronoFolders = [...data.folders].sort((a, b) => fullDate(a.folder).localeCompare(fullDate(b.folder)));
        const months = Array.from(new Set(chronoFolders.map((f) => monthOf(f.folder)))).sort().reverse();
        const curMonth = heatMonth !== "all" && months.includes(heatMonth) ? heatMonth : "all";
        const folders = curMonth === "all" ? chronoFolders : chronoFolders.filter((f) => monthOf(f.folder) === curMonth);
        const dogSet = new Set<string>();
        const cellMap = new Map<string, { folder: string; dog: string; photos: MaterialPhoto[] }>();
        for (const f of folders) {
          for (const d of f.dogs) {
            dogSet.add(d.name);
            cellMap.set(`${f.folder}\u0000${d.name}`, { folder: f.folder, dog: d.name, photos: d.photos });
          }
        }
        const allDogs = Array.from(dogSet).sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));

        const consensusGrade = (folder: string, dogName: string) => {
          const rs = ratingsOf(folder, dogName).filter((r) => raterF == null || r.user_id === raterF);
          if (!rs.length) return null;
          let best = rs[0].grade;
          for (const r of rs) {
            if ((GRADE_RANK[r.grade] ?? -2) > (GRADE_RANK[best] ?? -2)) best = r.grade;
          }
          return best;
        };

        const activeCell =
          selectedCell && cellMap.has(`${selectedCell.folder}\u0000${selectedCell.dog}`)
            ? cellMap.get(`${selectedCell.folder}\u0000${selectedCell.dog}`)!
            : null;

        // 给选中狗算上一天 / 下一天（同狗有照片的日期列表）
        const activeDogDates = activeCell
          ? folders.filter((f) => cellMap.has(`${f.folder}\u0000${activeCell.dog}`)).map((f) => f.folder)
          : [];
        const activeDateIdx = activeCell ? activeDogDates.indexOf(activeCell.folder) : -1;

        return (
          <div>
            {/* 图例与提示 */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
              <Space size={6} wrap>
                <Tag color="green" style={{ margin: 0 }}>S0 正常</Tag>
                <Tag color="gold" style={{ margin: 0 }}>S1 轻度</Tag>
                <Tag color="red" style={{ margin: 0 }}>S2 中重度</Tag>
                <Tag color="purple" style={{ margin: 0 }}>看不清</Tag>
                <Tag style={{ margin: 0, borderStyle: "dashed" }}>待评</Tag>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  · 左早→右新 · 点击任意格子弹窗看图并评级（{allDogs.length} 只狗 × {folders.length} 天）
                </Typography.Text>
              </Space>
              <Space size={6} wrap>
                {isAdmin && raters.length > 0 && (
                  <Select
                    size="small"
                    allowClear
                    placeholder="全部共识"
                    style={{ width: 155 }}
                    value={raterF}
                    onChange={(v) => {
                      raterInitRef.current = true;
                      setRaterF(v);
                    }}
                    options={raters.map((r) => ({
                      value: r.value,
                      label: String(r.label).includes("刘雪飞") ? `${r.label}（兽医）` : r.label,
                    }))}
                  />
                )}
                {months.length > 1 && (
                  <Segmented
                    size="small"
                    value={curMonth}
                    onChange={(v) => setHeatMonth(String(v))}
                    options={[
                      { value: "all", label: `全日期全览 (${chronoFolders.length}天)` },
                      ...months.map((m) => ({ value: m, label: m })),
                    ]}
                  />
                )}
              </Space>

            </div>

            {/* 热力日历矩阵 */}
            <div
              key={`${curSource}|${curMonth}|${folders.length}`}
              ref={(el) => {
                if (el && el.scrollWidth > el.clientWidth && el.dataset.scrolled !== "1") {
                  el.scrollLeft = el.scrollWidth;
                  el.dataset.scrolled = "1";
                }
              }}
              style={{
                overflowX: "auto",
                border: "1px solid rgba(255,255,255,0.1)",
                borderRadius: 8,
                background: "var(--sl-subtle-bg)",
                marginBottom: 14,
              }}
            >
              <table style={{ borderCollapse: "separate", borderSpacing: 3, width: "max-content", minWidth: "100%" }}>
                <thead>
                  <tr>
                    <th
                      style={{
                        position: "sticky",
                        left: 0,
                        zIndex: 2,
                        background: "var(--sl-surface)",
                        padding: "6px 10px",
                        textAlign: "left",
                        fontSize: 12,
                        fontWeight: 600,
                        minWidth: 155,
                        borderBottom: "1px solid var(--sl-border)",
                      }}
                    >
                      狗名 / 统计
                    </th>
                    {folders.map((f) => (
                      <th
                        key={f.folder}
                        style={{
                          padding: "5px 4px",
                          textAlign: "center",
                          fontSize: 11,
                          fontWeight: 600,
                          minWidth: 54,
                          whiteSpace: "nowrap",
                          color: "var(--sl-text)",
                          borderBottom: "1px solid var(--sl-border)",
                        }}
                        title={f.folder}
                      >
                        {shortDate(f.folder)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {allDogs.map((dName) => {
                    let s0 = 0, s1 = 0, s2 = 0;
                    for (const f of folders) {
                      if (!cellMap.has(`${f.folder}\u0000${dName}`)) continue;
                      const g = consensusGrade(f.folder, dName);
                      if (g === "S0") s0++;
                      else if (g === "S1") s1++;
                      else if (g === "S2") s2++;
                    }
                    return (
                      <tr key={dName}>
                        <td
                          style={{
                            position: "sticky",
                            left: 0,
                            zIndex: 1,
                            background: "var(--sl-surface)",
                            padding: "5px 10px",
                            whiteSpace: "nowrap",
                            borderRight: "1px solid var(--sl-border)",
                          }}
                        >
                          <div style={{ fontWeight: 600, fontSize: 12 }}>{dName}</div>
                          <div style={{ fontSize: 10, color: "var(--sl-text2)", marginTop: 1 }}>
                            {s0 > 0 && <span style={{ color: isDark ? "#95de64" : "#237804", marginRight: 5 }}>S0:{s0}</span>}
                            {s1 > 0 && <span style={{ color: isDark ? "#ffd666" : "#ad6800", marginRight: 5 }}>S1:{s1}</span>}
                            {s2 > 0 && <span style={{ color: isDark ? "#ff7875" : "#cf1322" }}>S2:{s2}</span>}
                            {s0 + s1 + s2 === 0 && <span>未评</span>}
                          </div>
                        </td>
                        {folders.map((f) => {
                          const cell = cellMap.get(`${f.folder}\u0000${dName}`);
                          if (!cell) {
                            return (
                              <td key={f.folder} style={{ textAlign: "center", color: "var(--sl-border2)", fontSize: 12 }}>
                                ·
                              </td>
                            );
                          }
                          const g = consensusGrade(f.folder, dName);
                          const st = g ? GRADE_STYLE[g] : null;
                          const rs = ratingsOf(f.folder, dName);
                          const diff = isAdmin && isDiff(f.folder, dName);
                          const isSel = activeCell?.folder === f.folder && activeCell?.dog === dName;
                          const tipLines = [
                            `${fullDate(f.folder)} · ${dName}（${cell.photos.length} 张照片）`,
                            ...rs.map((r) => `${r.user_name}：${r.grade}${r.note ? `（${r.note}）` : ""}`),
                            ...(rs.length === 0 ? ["尚未评级，点击看图评级"] : []),
                          ];
                          return (
                            <td key={f.folder} style={{ padding: 0, textAlign: "center" }}>
                              <Tooltip title={<div style={{ whiteSpace: "pre-line", fontSize: 12 }}>{tipLines.join("\n")}</div>}>
                                <div
                                  onClick={() => setSelectedCell({ folder: f.folder, dog: dName })}
                                  style={{
                                    position: "relative",
                                    cursor: "pointer",
                                    borderRadius: 5,
                                    padding: "3px 2px",
                                    minWidth: 50,
                                    height: 36,
                                    display: "flex",
                                    flexDirection: "column",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    background: st ? st.bg : (isDark ? "rgba(255,255,255,0.035)" : "#f8fafc"),
                                    border: isSel
                                      ? "2px solid #4096ff"
                                      : st
                                        ? `1px solid ${st.border}`
                                        : "1px dashed rgba(255,255,255,0.18)",
                                    color: st ? st.color : "var(--sl-text2)",
                                    userSelect: "none",
                                    boxShadow: isSel ? "0 0 0 2px rgba(64,150,255,0.28)" : undefined,
                                  }}
                                >
                                  <span style={{ fontSize: 12, fontWeight: 700, lineHeight: 1.1 }}>
                                    {st ? st.label : "待评"}
                                  </span>
                                  <span style={{ fontSize: 9, opacity: 0.72, lineHeight: 1.1, marginTop: 1 }}>
                                    {cell.photos.length}张
                                  </span>
                                  {diff && (
                                    <span
                                      style={{
                                        position: "absolute",
                                        top: 2,
                                        right: 2,
                                        width: 6,
                                        height: 6,
                                        borderRadius: 3,
                                        background: "#faad14",
                                      }}
                                    />
                                  )}
                                </div>
                              </Tooltip>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* 选中格子的看图与评级弹窗（支持单日看图 & 两天同步对比） */}
            {(() => {
              const compareCell =
                activeCell && compareFolder && cellMap.has(`${compareFolder} ${activeCell.dog}`)
                  ? cellMap.get(`${compareFolder} ${activeCell.dog}`)!
                  : null;
              const otherDates = activeCell ? activeDogDates.filter((d) => d !== activeCell.folder) : [];
              const toggleCompare = () => {
                if (!activeCell) return;
                if (compareFolder) {
                  setCompareFolder(null);
                  setPairMode(false);
                  setPairIdx(0);
                } else {
                  const def = activeDateIdx > 0 ? activeDogDates[activeDateIdx - 1] : (otherDates[otherDates.length - 1] ?? null);
                  if (def) {
                    setCompareFolder(def);
                    setPairIdx(0);
                  }
                }
              };
              const onPaneScroll = (src: "left" | "right") => {
                if (!syncScroll) return;
                if (scrollLockRef.current && scrollLockRef.current !== src) return;
                const from = src === "left" ? leftPaneRef.current : rightPaneRef.current;
                const to = src === "left" ? rightPaneRef.current : leftPaneRef.current;
                if (!from || !to) return;
                scrollLockRef.current = src;
                to.scrollTop = from.scrollTop;
                requestAnimationFrame(() => {
                  scrollLockRef.current = null;
                });
              };
              return (
            <Modal
              open={Boolean(activeCell)}
              onCancel={() => { setSelectedCell(null); setCompareFolder(null); setPairMode(false); setPairIdx(0); }}
              footer={null}
              centered
              destroyOnClose
              width={compareCell ? "min(1820px, 97vw)" : "min(1680px, 95vw)"}
              styles={{ body: { maxHeight: "86vh", overflowY: compareCell ? "hidden" : "auto", paddingTop: 10 } }}
              title={
                activeCell ? (
                  <Space size={8} wrap>
                    <Tag color="blue" style={{ margin: 0, fontSize: 13 }}>{fullDate(activeCell.folder)}</Tag>
                    <b style={{ fontSize: 15 }}>{activeCell.dog}</b>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {activeCell.photos.length} 张照片
                    </Typography.Text>
                    <Space size={4} style={{ marginLeft: 4 }}>
                      <Button
                        size="small"
                        disabled={activeDateIdx <= 0}
                        onClick={() => activeDateIdx > 0 && setSelectedCell({ folder: activeDogDates[activeDateIdx - 1], dog: activeCell.dog })}
                      >
                        ← 上一天
                      </Button>
                      <Button
                        size="small"
                        disabled={activeDateIdx < 0 || activeDateIdx >= activeDogDates.length - 1}
                        onClick={() => activeDateIdx < activeDogDates.length - 1 && setSelectedCell({ folder: activeDogDates[activeDateIdx + 1], dog: activeCell.dog })}
                      >
                        下一天 →
                      </Button>
                    </Space>
                    {otherDates.length > 0 && (
                      <Space size={6} wrap style={{ marginLeft: 8, paddingLeft: 10, borderLeft: "1px solid var(--sl-border2)" }}>
                        <Button
                          size="small"
                          type={compareCell ? "primary" : "default"}
                          onClick={toggleCompare}
                        >
                          {compareCell ? "✕ 退出对比" : "⇄ 两天对比"}
                        </Button>
                        {compareCell && (
                          <>
                            <Select
                              size="small"
                              style={{ width: 205 }}
                              value={compareCell.folder}
                              onChange={(v) => { setCompareFolder(v); setPairIdx(0); }}
                              options={[...otherDates].reverse().map((df) => {
                                const cg = consensusGrade(df, activeCell.dog);
                                const cnt = cellMap.get(`${df} ${activeCell.dog}`)?.photos.length ?? 0;
                                return { value: df, label: `${fullDate(df)} · ${cg ?? "待评"} (${cnt}张)` };
                              })}
                            />
                            <Segmented
                              size="small"
                              value={pairMode ? "pair" : "grid"}
                              onChange={(v) => { setPairMode(v === "pair"); setPairIdx(0); }}
                              options={[
                                { value: "grid", label: "分栏全览" },
                                { value: "pair", label: "逐张大图" },
                              ]}
                            />
                            {!pairMode && (
                              <Checkbox checked={syncScroll} onChange={(e) => setSyncScroll(e.target.checked)}>
                                <span style={{ fontSize: 12 }}>🔗 同步滚动</span>
                              </Checkbox>
                            )}
                          </>
                        )}
                      </Space>
                    )}
                  </Space>
                ) : null
              }
            >
              {activeCell && (() => {
                const rs = ratingsOf(activeCell.folder, activeCell.dog);
                if (!compareCell) {
                  return (
                    <div>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: 8,
                          padding: "8px 10px",
                          marginBottom: 12,
                          borderRadius: 6,
                          background: "var(--sl-subtle-bg)",
                          border: "1px solid var(--sl-border)",
                        }}
                      >
                        <SkinRatingBar
                          folder={activeCell.folder}
                          dog={activeCell.dog}
                          mine={rs.find((r) => r.user_id === userId)}
                          others={rs.filter((r) => r.user_id !== userId)}
                          onChanged={() => refetchRatings()}
                        />
                      </div>
                      {grid(activeCell.photos, true)}
                    </div>
                  );
                }
                const cmpRs = ratingsOf(compareCell.folder, compareCell.dog);
                if (pairMode) {
                  const maxLen = Math.max(compareCell.photos.length, activeCell.photos.length);
                  const safeIdx = Math.min(pairIdx, Math.max(0, maxLen - 1));
                  const pL = compareCell.photos[safeIdx];
                  const pR = activeCell.photos[safeIdx];
                  return (
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                        <Space size={6} wrap>
                          <Button size="small" disabled={safeIdx <= 0} onClick={() => setPairIdx(Math.max(0, safeIdx - 1))}>← 上一对</Button>
                          <Typography.Text strong>第 {safeIdx + 1} / {maxLen} 对</Typography.Text>
                          <Button size="small" disabled={safeIdx >= maxLen - 1} onClick={() => setPairIdx(Math.min(maxLen - 1, safeIdx + 1))}>下一对 →</Button>
                          <Space size={3} wrap style={{ marginLeft: 6 }}>
                            {Array.from({ length: maxLen }, (_, i) => (
                              <Button
                                key={i}
                                size="small"
                                type={i === safeIdx ? "primary" : "default"}
                                style={{ minWidth: 26, padding: "0 6px" }}
                                onClick={() => setPairIdx(i)}
                              >
                                {i + 1}
                              </Button>
                            ))}
                          </Space>
                        </Space>
                        <SkinRatingBar
                          folder={activeCell.folder}
                          dog={activeCell.dog}
                          mine={rs.find((r) => r.user_id === userId)}
                          others={rs.filter((r) => r.user_id !== userId)}
                          onChanged={() => refetchRatings()}
                        />
                      </div>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                        {[
                          { tag: `对比日 · ${fullDate(compareCell.folder)}`, clr: "purple", photo: pL },
                          { tag: `当前日 · ${fullDate(activeCell.folder)}`, clr: "blue", photo: pR },
                        ].map((side, si) => (
                          <div key={si} style={{ border: "1px solid var(--sl-border)", borderRadius: 8, padding: 8, background: "var(--sl-subtle-bg)" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                              <Tag color={side.clr} style={{ margin: 0, fontWeight: 700 }}>{side.tag}</Tag>
                              <Typography.Text type="secondary" style={{ fontSize: 12 }}>{side.photo?.filename ?? "该序号无图"}</Typography.Text>
                            </div>
                            <div style={{ height: "62vh", background: "var(--sl-fill2)", borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
                              {side.photo && urls[side.photo.rel_path] ? (
                                <img src={urls[side.photo.rel_path]} alt={side.photo.filename} style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }} />
                              ) : side.photo ? <Spin /> : <Typography.Text type="secondary">当天无此序号照片</Typography.Text>}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                }
                return (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, height: "76vh" }}>
                    {/* 左栏：对比日 */}
                    <div
                      ref={leftPaneRef}
                      onScroll={() => onPaneScroll("left")}
                      style={{ overflowY: "auto", paddingRight: 6, borderRight: "1px solid var(--sl-border)" }}
                    >
                      <div style={{ position: "sticky", top: 0, zIndex: 5, background: "var(--sl-surface)", paddingBottom: 8, marginBottom: 8, borderBottom: "1px solid var(--sl-border)" }}>
                        <Space size={6} wrap style={{ marginBottom: 6 }}>
                          <Tag color="purple" style={{ margin: 0, fontWeight: 700 }}>对比日 · {fullDate(compareCell.folder)}</Tag>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>{compareCell.photos.length} 张</Typography.Text>
                        </Space>
                        <SkinRatingBar
                          folder={compareCell.folder}
                          dog={compareCell.dog}
                          mine={cmpRs.find((r) => r.user_id === userId)}
                          others={cmpRs.filter((r) => r.user_id !== userId)}
                          onChanged={() => refetchRatings()}
                        />
                      </div>
                      {grid(compareCell.photos, true, true)}
                    </div>
                    {/* 右栏：当前日 */}
                    <div
                      ref={rightPaneRef}
                      onScroll={() => onPaneScroll("right")}
                      style={{ overflowY: "auto", paddingLeft: 2 }}
                    >
                      <div style={{ position: "sticky", top: 0, zIndex: 5, background: "var(--sl-surface)", paddingBottom: 8, marginBottom: 8, borderBottom: "1px solid var(--sl-border)" }}>
                        <Space size={6} wrap style={{ marginBottom: 6 }}>
                          <Tag color="blue" style={{ margin: 0, fontWeight: 700 }}>当前日 · {fullDate(activeCell.folder)}</Tag>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>{activeCell.photos.length} 张</Typography.Text>
                        </Space>
                        <SkinRatingBar
                          folder={activeCell.folder}
                          dog={activeCell.dog}
                          mine={rs.find((r) => r.user_id === userId)}
                          others={rs.filter((r) => r.user_id !== userId)}
                          onChanged={() => refetchRatings()}
                        />
                      </div>
                      {grid(activeCell.photos, true, true)}
                    </div>
                  </div>
                );
              })()}
            </Modal>
              );
            })()}
          </div>
        );
      })() : (
      <Collapse
        key={`${curSource}|${dog ?? ""}`}
        accordion
        destroyInactivePanel
        defaultActiveKey={data.folders[0].folder}
        onChange={(k) => {
          const target = Array.isArray(k) ? k[0] : k;
          if (!target) return;
          requestAnimationFrame(() => {
            const el = document.querySelector(`[data-pg-folder="${CSS.escape(String(target))}"]`);
            el?.scrollIntoView({ behavior: "smooth", block: "start" });
          });
        }}
        items={data.folders.map((f) => ({
          key: f.folder,
          label: (
            <Space data-pg-folder={f.folder} style={{ scrollMarginTop: 12 }}>
              <b>{f.folder}</b>
              {!f.ok && <Tag color="orange">未整理（目录名没有 -ok）</Tag>}
              <Typography.Text type="secondary">{f.dogs.map((d) => `${d.name} ${d.photos.length}`).join(" · ")}</Typography.Text>
              {rating && (() => {
                const done = f.dogs.filter((d) => ratingsOf(f.folder, d.name).some((r) => r.user_id === userId)).length;
                return <Tag color={done === f.dogs.length ? "success" : "processing"}>我已评 {done}/{f.dogs.length}</Tag>;
              })()}
              {rating && isAdmin && (() => {
                // 管理员：这一天每个人评了几只
                const cnt = new Map<string, number>();
                for (const r of ratings ?? []) {
                  if (r.folder === f.folder && r.user_id !== userId && f.dogs.some((d) => d.name === r.dog_folder)) cnt.set(r.user_name, (cnt.get(r.user_name) ?? 0) + 1);
                }
                const diff = f.dogs.filter((d) => isDiff(f.folder, d.name)).length;
                return (
                  <>
                    {[...cnt].map(([n, c]) => <Tag key={n} style={{ marginRight: 0 }}>{n} {c}/{f.dogs.length}</Tag>)}
                    {diff > 0 && <Tag color="warning" style={{ marginRight: 0 }}>{diff} 只评得不一样</Tag>}
                  </>
                );
              })()}
            </Space>
          ),
          children: (
            <Collapse
              size="small"
              defaultActiveKey={f.dogs.map((d) => d.name)}
              items={f.dogs.map((d) => {
                const rs = rating ? ratingsOf(f.folder, d.name) : [];
                return {
                  key: d.name,
                  label: <Space><b>{d.name}</b><Typography.Text type="secondary">{d.photos.length} 张</Typography.Text></Space>,
                  // 评级条挂在标题栏右边：看完这只狗的照片顺手点一档
                  extra: rating ? (
                    <SkinRatingBar folder={f.folder} dog={d.name} mine={rs.find((r) => r.user_id === userId)}
                      others={rs.filter((r) => r.user_id !== userId)} onChanged={() => refetchRatings()} />
                  ) : undefined,
                  children: grid(d.photos),
                };
              })}
            />
          ),
        }))}
      />
      )}
    </div>
  );
}


// 贴在预览图正上方的路径标签：不能给 antd 的 img 套容器（会破坏它的尺寸约束），
// 所以单独 fixed 定位，位置按实际渲染出来的图片边框算（缩放/旋转/换图都跟着走）
function ImageCaption({ text }: { text: string }) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const img = document.querySelector<HTMLImageElement>(".ant-image-preview-img");
      if (img) {
        const r = img.getBoundingClientRect();
        setPos((prev) => {
          const next = { top: Math.max(8, r.top - 34), left: r.left + r.width / 2 };
          return prev && Math.abs(prev.top - next.top) < 1 && Math.abs(prev.left - next.left) < 1 ? prev : next;
        });
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [text]);
  if (!pos) return null;
  return (
    <div style={{ position: "fixed", top: pos.top, left: pos.left, transform: "translateX(-50%)", background: "rgba(0,0,0,0.6)", color: "#fff", padding: "4px 12px", borderRadius: 4, fontSize: 13, pointerEvents: "none", zIndex: 1, whiteSpace: "nowrap" }}>
      {text}
    </div>
  );
}
