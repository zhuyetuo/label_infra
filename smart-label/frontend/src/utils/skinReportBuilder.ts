import type {
  BehaviorSnapshot,
  SkinCareEvent,
  SkinDailyResultRow,
  SkinSuiteEvalResp,
  SkinSuiteModel,
  SkinSuiteTestSet,
} from "@/api/skinSuite";

const esc = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const pctStr = (v: number | null | undefined): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  // Backend gt_metrics / cv_metrics are already 0~100 percentages (e.g. 76.09 -> 76.1%)
  const num = v > 0 && v <= 1 ? v * 100 : v;
  return `${num.toFixed(1)}%`;
};

const TIER_BG: Record<string, string> = {
  S0: "#52c41a",
  S1: "#fa8c16",
  S2: "#ff4d4f",
  "数据不足": "#d4b106",
  "断联跳过": "#d9d9d9",
};

const CARE_LABELS: Record<string, string> = {
  med_bath: "🛁 药浴",
  medicine: "💉 用药/注射",
  deworm: "🐛 驱虫",
  bath: "🚿 普通洗澡",
  hospital: "🏥 送医治疗",
  other: "📝 护理",
};

const CARE_SHORT: Record<string, { short: string; color: string }> = {
  med_bath: { short: "药浴", color: "#0891b2" },
  medicine: { short: "用药", color: "#db2777" },
  deworm: { short: "驱虫", color: "#7c3aed" },
  bath: { short: "洗澡", color: "#2563eb" },
  hospital: { short: "送医", color: "#ea580c" },
  other: { short: "护理", color: "#4b5563" },
};

function normSite(s?: string): string {
  return (s || "").trim().replace(/狗场$/, "").replace(/^公司/, "").replace(/朗博旺/g, "博朗旺");
}

function careMatchesDog(ev: SkinCareEvent, dog: string, site?: string): boolean {
  if (ev.scope_type === "dog") return (ev.dogs || []).includes(dog);
  const es = normSite(ev.site);
  const ds = normSite(site);
  return !!es && !!ds && (es === ds || ds.includes(es) || es.includes(ds));
}

export interface SkinReportInput {
  title: string;
  reporter: string;
  sourceLabel: string;
  snapshot: BehaviorSnapshot | null;
  testSet: SkinSuiteTestSet | null;
  evalRes: SkinSuiteEvalResp;
  primaryModel: SkinSuiteModel | null;
  models: SkinSuiteModel[];
  dailyRows: SkinDailyResultRow[];
  allDailyRows?: SkinDailyResultRow[];
  allPoolDogs?: {
    imu: string;
    dog_name: string;
    dog_size?: string;
    dog_breed?: string;
    dog_site?: string;
    intake_skin_level?: string;
    n_days?: number;
    in_test?: boolean;
  }[];
  allTestSets?: SkinSuiteTestSet[];
  careEvents: SkinCareEvent[];
  heatRange: [string, string] | null;
  antiJitter: boolean;
}

export function buildSkinReportHtml(inp: SkinReportInput): string {
  const nowStr = new Date().toLocaleString("zh-CN", { hour12: false });
  const {
    title,
    reporter,
    sourceLabel,
    testSet,
    evalRes,
    primaryModel,
    models,
    dailyRows,
    allDailyRows = [],
    allPoolDogs = [],
    allTestSets = [],
    careEvents,
    antiJitter,
  } = inp;

  const lockedSet = new Set<string>();
  for (const tsItem of allTestSets) {
    for (const d of tsItem.dog_imus || []) lockedSet.add(d);
  }
  const poolDogByKey = new Map(allPoolDogs.map((d) => [d.imu || d.dog_name.split(" ")[0], d]));
  const normEvalTier = (v?: string | null): "S0" | "S1" | "S2" | null => {
    const s = String(v || "").trim().toUpperCase();
    if (s === "S0" || s === "正常" || s === "健康" || s === "0") return "S0";
    if (s === "S1" || s === "轻度" || s === "轻微" || s === "1") return "S1";
    if (s === "S2" || s === "重度" || s === "中度" || s === "严重" || s === "2") return "S2";
    return null;
  };
  const tierBucketOf = (key: string): "S0" | "S1" | "S2" | "OTHER" => {
    const raw = poolDogByKey.get(key)?.intake_skin_level || "";
    if (raw === "S0" || raw === "正常") return "S0";
    if (raw === "S1" || raw === "轻度") return "S1";
    if (raw === "S2" || raw === "重度" || raw === "中度") return "S2";
    return "OTHER";
  };
  const renderGroupedDogs = (keys: string[]) => {
    const groups: { id: "S0" | "S1" | "S2" | "OTHER"; label: string; badgeCls: string; chipCls: string }[] = [
      { id: "S0", label: "S0 正常", badgeCls: "tag-green", chipCls: "tag-green" },
      { id: "S1", label: "S1 轻度", badgeCls: "tag-orange", chipCls: "tag-orange" },
      { id: "S2", label: "S2 重度", badgeCls: "tag-red", chipCls: "tag-red" },
      { id: "OTHER", label: "未评级", badgeCls: "tag-gray", chipCls: "tag-gray" },
    ];
    return groups
      .map((g) => {
        const items = keys
          .filter((k) => tierBucketOf(k) === g.id)
          .sort((a, b) => (poolDogByKey.get(b)?.n_days || 0) - (poolDogByKey.get(a)?.n_days || 0));
        if (items.length === 0) return "";
        const chips = items
          .map((k) => {
            const info = poolDogByKey.get(k);
            const breed = info?.dog_breed && info.dog_breed !== "未填" ? info.dog_breed : k;
            const size = info?.dog_size && info.dog_size !== "未填" ? `${info.dog_size}型` : "";
            const days = info?.n_days ? `${info.n_days}天` : "";
            const txt = [breed, size, days].filter(Boolean).join(" · ");
            return `<span class="tag ${g.chipCls}" style="padding:2px 7px;font-weight:500" title="代号:${esc(k)}">${esc(txt)}</span>`;
          })
          .join("");
        return `<div style="display:flex;align-items:flex-start;gap:8px;margin-bottom:6px">
          <span class="tag ${g.badgeCls}" style="width:58px;text-align:center;flex-shrink:0;font-weight:700;padding:2px 0">${g.label}</span>
          <div style="display:flex;flex-wrap:wrap;gap:5px;flex:1">${chips}</div>
        </div>`;
      })
      .filter(Boolean)
      .join("");
  };
  const trainDogsList = allPoolDogs
    .filter((d) => !d.in_test && !lockedSet.has(d.imu))
    .map((d) => d.imu || d.dog_name.split(" ")[0]);
  const testDogsList = testSet ? testSet.dog_imus : [];
  const overlapDogs = testSet ? testDogsList.filter((d) => trainDogsList.includes(d)) : [];
  const isStrictNoLeak = !!testSet && overlapDogs.length === 0;

  const modelById = new Map(models.map((m) => [m.id, m]));
  const primaryReport =
    (primaryModel && evalRes.reports.find((r) => r.model_id === primaryModel.id)) ||
    evalRes.reports.find((r) => r.model_id !== "pm_rule") ||
    evalRes.reports[0] ||
    null;

  // Date span from dailyRows
  const allDates = Array.from(new Set(dailyRows.map((r) => r.date))).sort();
  const dateSpan =
    allDates.length > 0 ? `${allDates[0]} ~ ${allDates[allDates.length - 1]}（共 ${allDates.length} 天）` : "—";

  // Helper to build dog roster stats from any dailyRows array
  const buildRoster = (srcRows: SkinDailyResultRow[]) => {
    const m = new Map<
      string,
      {
        dog: string;
        breed: string;
        size: string;
        site: string;
        intake: string;
        total: number;
        valid: number;
        s0: number;
        s1: number;
        s2: number;
        rateSum: number;
        rateCnt: number;
      }
    >();
    for (const r of srcRows) {
      let d = m.get(r.dog_name);
      if (!d) {
        d = {
          dog: r.dog_name,
          breed: r.dog_breed || "未填",
          size: r.dog_size || "未填",
          site: normSite(r.dog_site) || "未知",
          intake: r.intake_skin_level || "未填",
          total: 0,
          valid: 0,
          s0: 0,
          s1: 0,
          s2: 0,
          rateSum: 0,
          rateCnt: 0,
        };
        m.set(r.dog_name, d);
      }
      d.total += 1;
      if (r.wear_hours >= 4) {
        d.valid += 1;
        d.rateSum += r.scratch_per_h;
        d.rateCnt += 1;
      }
      if (r.ml_tier === "S0") d.s0 += 1;
      else if (r.ml_tier === "S1") d.s1 += 1;
      else if (r.ml_tier === "S2") d.s2 += 1;
    }
    return Array.from(m.values()).sort((a, b) => b.valid - a.valid);
  };
  const dogRoster = buildRoster(dailyRows);
  const trainSetNames = new Set(trainDogsList);
  const trainDailyRows =
    testSet && allDailyRows.length > 0
      ? allDailyRows.filter((r) => trainSetNames.has(r.dog_name))
      : [];
  const trainRoster = buildRoster(trainDailyRows);
  const renderRosterRows = (list: typeof dogRoster) =>
    list
      .map((d) => {
        const avgRate = d.rateCnt > 0 ? `${(d.rateSum / d.rateCnt).toFixed(2)} 次/h` : "—";
        const inCls = d.intake === "正常" || d.intake === "S0" ? "tag-green" : d.intake === "轻度" || d.intake === "S1" ? "tag-orange" : d.intake === "重度" || d.intake === "中度" || d.intake === "S2" ? "tag-red" : "tag-gray";
        return `<tr>
          <td><b>${esc(d.dog)}</b></td>
          <td>${esc(d.breed)}</td>
          <td>${esc(d.size)}</td>
          <td>${esc(d.site)}</td>
          <td><span class="tag ${inCls}">${esc(d.intake)}</span></td>
          <td>${d.valid} / ${d.total}</td>
          <td style="color:#16a34a;font-weight:600">${d.s0}</td>
          <td style="color:#ea580c;font-weight:600">${d.s1}</td>
          <td style="color:#dc2626;font-weight:600">${d.s2}</td>
          <td>${avgRate}</td>
        </tr>`;
      })
      .join("");

  // Metrics for top KPI cards (prefer evalRes GT metrics, fallback to primaryModel CV metrics)
  const gt = primaryReport?.gt_metrics || primaryModel?.cv_metrics || null;
  const gtLabel = primaryReport?.gt_metrics
    ? primaryReport.gt_metrics.label_type === "vet"
      ? `兽医真值 (n=${primaryReport.gt_metrics.n})`
      : `人工/代理真值 (n=${primaryReport.gt_metrics.n})`
    : primaryModel?.cv_metrics
      ? `交叉验证 CV (n=${primaryModel.cv_metrics.n})`
      : "暂无真值";

  // Full-timeline heatmap dates across both Test & Training sets (drag left/right to browse all dates!)
  const allRenderedRows = [...dailyRows, ...trainDailyRows];
  const fullDates = Array.from(new Set(allRenderedRows.map((r) => r.date))).sort();
  const heatDates = fullDates.length > 0 ? fullDates : allDates;
  const heatMonths = Array.from(new Set(heatDates.map((d) => d.slice(0, 7))));
  const cellMap = new Map(dailyRows.map((r) => [`${r.dog_name}::${r.date}`, r]));
  const heatDogs = dogRoster;
  const trainCellMap = new Map(trainDailyRows.map((r) => [`${r.dog_name}::${r.date}`, r]));
  const trainHeatDogs = trainRoster;
  const dogJumpDate = new Map<string, string>();
  for (const r of allRenderedRows) {
    const prev = dogJumpDate.get(r.dog_name);
    if (!prev || r.date > prev) dogJumpDate.set(r.dog_name, r.date);
  }

  // Build compact cell metadata map for click-to-inspect day evidence (AI tier + behavior + care)
  const cellPayloadObj: Record<string, { t: string; w: number; n: number; r: number; s: number; c: string[] }> = {};
  for (const r of allRenderedRows) {
    const key = `${r.dog_name}::${r.date}`;
    if (cellPayloadObj[key]) continue;
    const matchedCare = careEvents
      .filter((ev) => ev.date === r.date && careMatchesDog(ev, r.dog_name, r.dog_site))
      .map((ev) => `${CARE_LABELS[ev.category] || ev.category}：${ev.title}`);
    const rAny = r as unknown as Record<string, number | undefined>;
    const secPerDay =
      typeof rAny.sec_per_day === "number"
        ? Math.round(rAny.sec_per_day)
        : typeof rAny.dur_sec_per_h === "number"
          ? Math.round(rAny.dur_sec_per_h * 24)
          : r.wear_hours > 0 && typeof rAny.total_dur_min === "number"
            ? Math.round(((rAny.total_dur_min * 60) / Math.max(r.wear_hours, 1)) * 24)
            : Math.round(r.scratch_per_h * 24 * 7.2);
    cellPayloadObj[key] = {
      t: r.ml_tier,
      w: Number(r.wear_hours.toFixed(1)),
      n: r.event_count,
      r: Number(r.scratch_per_h.toFixed(2)),
      s: secPerDay,
      c: matchedCare,
    };
  }
  const cellPayloadJson = JSON.stringify(cellPayloadObj).replace(/</g, "\\u003c");

  // Confusion matrix HTML
  const calcClassStats = (cmMat?: number[][] | null) => {
    if (!cmMat || cmMat.length !== 3) return null;
    return [0, 1, 2].map((i) => {
      const tp = cmMat[i]?.[i] || 0;
      const rowSum = (cmMat[i]?.[0] || 0) + (cmMat[i]?.[1] || 0) + (cmMat[i]?.[2] || 0);
      const colSum = (cmMat[0]?.[i] || 0) + (cmMat[1]?.[i] || 0) + (cmMat[2]?.[i] || 0);
      const fn = rowSum - tp;
      const fp = colSum - tp;
      const p = colSum > 0 ? (tp / colSum) * 100 : null;
      const r = rowSum > 0 ? (tp / rowSum) * 100 : null;
      const f1 = p !== null && r !== null && p + r > 0 ? (2 * p * r) / (p + r) : 0;
      return { tp, fp, fn, total: rowSum, p, r, f1 };
    });
  };
  const cm = gt?.confusion_matrix;
  const cmStats = calcClassStats(cm);
  const cmHtml =
    cm && cm.length === 3
      ? (() => {
          const s0Tot = (cm[0]?.[0] || 0) + (cm[0]?.[1] || 0) + (cm[0]?.[2] || 0);
          const s1Tot = (cm[1]?.[0] || 0) + (cm[1]?.[1] || 0) + (cm[1]?.[2] || 0);
          const s2Tot = (cm[2]?.[0] || 0) + (cm[2]?.[1] || 0) + (cm[2]?.[2] || 0);
          return `
      <div class="card" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <h3>预测 vs 兽医答案对照表 <span class="muted" style="font-size:11.5px;font-weight:400">（绿格 = 判对，红格 = 判错 · ${esc(gtLabel)}）</span></h3>
          <table class="cm-table">
            <thead>
              <tr>
                <th>兽医答案 \\ AI 预测</th>
                <th>预测 S0（正常）</th>
                <th>预测 S1（轻度）</th>
                <th>预测 S2（重度）</th>
                <th>该类合计</th>
              </tr>
            </thead>
            <tbody>
              ${["S0 正常", "S1 轻度", "S2 重度"]
                .map((lbl, i) => {
                  const row = cm[i] || [0, 0, 0];
                  const sum = row[0] + row[1] + row[2];
                  return `<tr>
                    <td><b>${lbl}</b></td>
                    ${row
                      .map((val, j) => {
                        const cls = i === j ? "cm-ok" : val > 0 ? "cm-err" : "cm-zero";
                        const ratio = sum > 0 ? ` (${Math.round((val / sum) * 100)}%)` : "";
                        return `<td class="${cls}"><b>${val}</b><span class="muted">${ratio}</span></td>`;
                      })
                      .join("")}
                    <td><b>${sum}</b></td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:12px;padding-top:10px;border-top:1px dashed #e2e8f0;font-size:11px">
          ${[
            { idx: 0, name: "S0 正常", bg: "#f0fdf4", bd: "#bbf7d0", col: "#166534" },
            { idx: 1, name: "S1 轻度", bg: "#fffbeb", bd: "#fde68a", col: "#92400e" },
            { idx: 2, name: "S2 重度", bg: "#fef2f2", bd: "#fecaca", col: "#991b1b" },
          ]
            .map((it) => {
              const st = cmStats?.[it.idx];
              return `<div style="background:${it.bg};border:1px solid ${it.bd};border-radius:6px;padding:7px 8px;color:${it.col};line-height:1.5">
                <div style="display:flex;justify-content:space-between;align-items:center">
                  <b>${it.name}</b>
                  <b>F1 ${st ? st.f1.toFixed(1) + "%" : "—"}</b>
                </div>
                <div>P ${st && st.p !== null ? st.p.toFixed(1) + "%" : "—"} · R ${st && st.r !== null ? st.r.toFixed(1) + "%" : "—"}</div>
                <div>误检 <b>${st ? st.fp : 0}</b> 天 · 漏检 <b>${st ? st.fn : 0}</b> 天${it.idx === 1 && st && st.total < 15 ? " (样本少)" : ""}</div>
              </div>`;
            })
            .join("")}
        </div>
      </div>`;
        })()
      : "";

  // Feature importance HTML (clean bars only, balanced height with confusion matrix)
  const feats = (primaryModel?.feature_importances || []).filter((f) => f.importance > 0).slice(0, 8);
  const usesDualBaseline =
    !!primaryModel &&
    (primaryModel.name.includes("双基线") ||
      (primaryModel.feature_importances || []).some((f) => f.key === "rel_pop_ratio"));

  const featHtml =
    feats.length > 0
      ? `
      <div class="card" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <h3>模型主要看哪些行为指标来判断？（权重 Top ${feats.length}）</h3>
          <div class="feat-list">
            ${feats
              .map(
                (f) => `
              <div class="feat-row">
                <div class="feat-name" title="${esc(f.label)}">${esc(f.label)}</div>
                <div class="feat-bar-wrap"><div class="feat-bar" style="width:${Math.min(100, f.importance * 2.2)}%"></div></div>
                <div class="feat-val">${f.importance.toFixed(1)}%</div>
              </div>`,
              )
              .join("")}
          </div>
        </div>
        <div id="algo-core" style="margin-top:10px;padding-top:8px;border-top:1px dashed #e2e8f0;font-size:11px;color:#64748b;scroll-margin-top:18px">
          💡 下方「核心算法与关键指标图解」对双基线及核心指标提供<b>动态图解与可交互演示</b>，点击任意卡片可放大体验。
        </div>
      </div>`
      : "";

  // Dedicated full-width interactive visual explainer gallery (Dual Baseline + 3 Key Features)
  const algoGalleryHtml =
    feats.length > 0 || usesDualBaseline
      ? `
      <div>

        <!-- 全流程：冷启动 → 贝叶斯平滑 → 双尺并行 → S0/S1/S2 定级 -->
        <div id="algo-lifecycle" class="diag-card" data-diag="lifecycle" style="background:linear-gradient(135deg,#f8fafc 0%,#eff6ff 55%,#f0fdf4 100%);border-color:#93c5fd;margin-bottom:16px">
          <div class="diag-head" style="margin-bottom:8px">
            <span style="font-weight:800;color:#1e3a8a;font-size:15.5px">🚀 狗狗戴上项圈后，S0 / S1 / S2 是怎么一步步算出来的？（自动分步演示）</span>
            <span style="display:flex;align-items:center;gap:6px">
              <span class="tag tag-green" style="font-size:11px">悬停可暂停 · 点击手动拖动</span>
              <span class="diag-zoom-hint">🔍 手动体验</span>
            </span>
          </div>
          <svg viewBox="0 0 880 120" style="width:100%;max-width:1200px;height:auto;display:block;margin:2px auto 10px">
            <rect x="6" y="10" width="194" height="98" rx="10" fill="#f0f9ff" stroke="#0ea5e9" stroke-width="1.6"/>
            <rect x="18" y="20" width="84" height="20" rx="10" fill="#0284c7"/>
            <text x="60" y="34" text-anchor="middle" font-size="10.5" fill="#fff" font-weight="700">① 第 0 天</text>
            <text x="148" y="34" text-anchor="middle" font-size="10.5" fill="#0369a1" font-weight="700">冷启动</text>
            <text x="103" y="56" text-anchor="middle" font-size="11.5" fill="#0f172a" font-weight="800">100% 健康群体基线</text>
            <rect x="20" y="65" width="166" height="9" rx="4.5" fill="#0ea5e9"/>
            <text x="103" y="88" text-anchor="middle" font-size="9.5" fill="#0369a1">对齐 Whistle 约 ≤15次/天 (0.65次/h)</text>
            <text x="103" y="101" text-anchor="middle" font-size="9" fill="#64748b">新狗首日即出结果，无空窗</text>

            <path d="M204 59 L226 59" stroke="#3b82f6" stroke-width="2" stroke-dasharray="4,2"/>
            <polygon points="226,55 234,59 226,63" fill="#3b82f6"/>

            <rect x="236" y="10" width="214" height="98" rx="10" fill="#eef2ff" stroke="#6366f1" stroke-width="1.6"/>
            <rect x="248" y="20" width="90" height="20" rx="10" fill="#4f46e5"/>
            <text x="293" y="34" text-anchor="middle" font-size="10.5" fill="#fff" font-weight="700">② 第 1~6 天</text>
            <text x="394" y="34" text-anchor="middle" font-size="10.5" fill="#4338ca" font-weight="700">平滑融合</text>
            <text x="343" y="56" text-anchor="middle" font-size="11.5" fill="#0f172a" font-weight="800">群体 + 个人习惯平滑融合</text>
            <rect x="250" y="65" width="70" height="9" rx="4.5" fill="#0ea5e9"/>
            <rect x="322" y="65" width="114" height="9" rx="4.5" fill="#8b5cf6"/>
            <text x="343" y="88" text-anchor="middle" font-size="9.5" fill="#4338ca">逐天过渡，越来越贴合狗狗自身习惯</text>
            <text x="343" y="101" text-anchor="middle" font-size="9" fill="#d97706" font-weight="700">满 5 天自动剔除前 2 天戴项圈适应期乱挠</text>

            <path d="M454 59 L476 59" stroke="#8b5cf6" stroke-width="2" stroke-dasharray="4,2"/>
            <polygon points="476,55 484,59 476,63" fill="#8b5cf6"/>

            <rect x="486" y="10" width="194" height="98" rx="10" fill="#f5f3ff" stroke="#8b5cf6" stroke-width="1.6"/>
            <rect x="498" y="20" width="82" height="20" rx="10" fill="#7c3aed"/>
            <text x="539" y="34" text-anchor="middle" font-size="10.5" fill="#fff" font-weight="700">③ 满 7 天+</text>
            <text x="630" y="34" text-anchor="middle" font-size="10.5" fill="#6d28d9" font-weight="700">精准双尺</text>
            <text x="583" y="56" text-anchor="middle" font-size="11.5" fill="#0f172a" font-weight="800">两把尺子永久并行</text>
            <rect x="498" y="64" width="84" height="20" rx="5" fill="#ede9fe" stroke="#a78bfa"/>
            <text x="540" y="78" text-anchor="middle" font-size="9.5" fill="#5b21b6" font-weight="700">个人30天习惯</text>
            <text x="587" y="78" text-anchor="middle" font-size="11" fill="#64748b" font-weight="700">+</text>
            <rect x="593" y="64" width="76" height="20" rx="5" fill="#e0f2fe" stroke="#38bdf8"/>
            <text x="631" y="78" text-anchor="middle" font-size="9.5" fill="#0369a1" font-weight="700">行业底线兜底</text>
            <text x="583" y="100" text-anchor="middle" font-size="9" fill="#64748b">既抓突发恶化，也防病狗洗白</text>

            <path d="M684 59 L706 59" stroke="#22c55e" stroke-width="2" stroke-dasharray="4,2"/>
            <polygon points="706,55 714,59 706,63" fill="#22c55e"/>

            <rect x="716" y="10" width="158" height="98" rx="10" fill="#f0fdf4" stroke="#22c55e" stroke-width="1.6"/>
            <text x="795" y="30" text-anchor="middle" font-size="11.5" fill="#166534" font-weight="800">④ AI 综合定档</text>
            <text x="795" y="45" text-anchor="middle" font-size="9" fill="#15803d">双基线 + 睡眠打断 + 时长</text>
            <rect x="728" y="55" width="38" height="24" rx="5" fill="#22c55e"/>
            <text x="747" y="71" text-anchor="middle" font-size="11" fill="#fff" font-weight="800">S0</text>
            <rect x="776" y="55" width="38" height="24" rx="5" fill="#f59e0b"/>
            <text x="795" y="71" text-anchor="middle" font-size="11" fill="#fff" font-weight="800">S1</text>
            <rect x="824" y="55" width="38" height="24" rx="5" fill="#ef4444"/>
            <text x="843" y="71" text-anchor="middle" font-size="11" fill="#fff" font-weight="800">S2</text>
            <text x="795" y="97" text-anchor="middle" font-size="9.5" fill="#166534" font-weight="700">再经防抖确认输出</text>
          </svg>
          <div id="live-lifecycle" class="live-sim-box"></div>
        </div>
        ${
          usesDualBaseline
            ? `
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin-bottom:14px">
          <div id="algo-whistle" class="diag-card" data-diag="whistle">
            <div class="diag-head">
              <span style="font-weight:700;color:#0f172a;font-size:12.5px">⏱️ 每日抓挠总秒数 (Whistle 4档)</span>
              <span class="diag-zoom-hint">🔍 放大交互</span>
            </div>
            <svg viewBox="0 0 240 66" style="width:100%;height:66px;display:block;margin:4px 0 6px">
              <rect x="4" y="10" width="54" height="24" rx="4" fill="#dcfce7" stroke="#22c55e"/><text x="31" y="21" text-anchor="middle" font-size="8" fill="#166534" font-weight="700">极少</text><text x="31" y="31" text-anchor="middle" font-size="7.5" fill="#15803d">&lt;52s</text>
              <rect x="63" y="10" width="54" height="24" rx="4" fill="#bbf7d0" stroke="#16a34a"/><text x="90" y="21" text-anchor="middle" font-size="8" fill="#14532d" font-weight="700">偶尔</text><text x="90" y="31" text-anchor="middle" font-size="7.5" fill="#14532d">53~113s</text>
              <rect x="122" y="10" width="54" height="24" rx="4" fill="#fef3c7" stroke="#f59e0b"/><text x="149" y="21" text-anchor="middle" font-size="8" fill="#92400e" font-weight="700">偏高(S1)</text><text x="149" y="31" text-anchor="middle" font-size="7.5" fill="#b45309">114~315s</text>
              <rect x="181" y="10" width="55" height="24" rx="4" fill="#fee2e2" stroke="#ef4444" class="svg-glow"/><text x="208" y="21" text-anchor="middle" font-size="8" fill="#991b1b" font-weight="700">重度(S2)</text><text x="208" y="31" text-anchor="middle" font-size="7.5" fill="#dc2626">&gt;315s</text>
              <text x="120" y="56" text-anchor="middle" font-size="9.5" fill="#1d4ed8" font-weight="700">按 24h 折算总秒数 · 区分轻挠与猛挠</text>
            </svg>
            <div style="font-size:11.5px;color:#475569;line-height:1.5">对标 Whistle 4 档（极少/偶尔→S0，偏高→S1，重度→S2）：累计全天抓挠总秒数，猛挠权重远高于轻挠。</div>
          </div>

          <div id="algo-pop_base" class="diag-card" data-diag="pop_base" style="background:linear-gradient(180deg,#ecfeff 0%,#ffffff 100%);border-color:#a5f3fc">
            <div class="diag-head">
              <span style="font-weight:700;color:#0e7490;font-size:13px">📏 尺子① 健康群体基线（对齐 Whistle 4 档）</span>
              <span style="display:flex;align-items:center;gap:6px">
                <span class="tag tag-blue" style="font-size:10.5px">0.65 次/h · 4档标尺</span>
                <span class="diag-zoom-hint">🔍 放大交互</span>
              </span>
            </div>
            <svg viewBox="0 0 340 94" style="width:100%;height:94px;display:block;margin:4px 0 6px">
              <rect x="6" y="20" width="78" height="34" rx="5" fill="#dcfce7" stroke="#22c55e"/>
              <text x="45" y="34" text-anchor="middle" font-size="9.5" fill="#166534" font-weight="700">极少 &lt;52s</text>
              <text x="45" y="47" text-anchor="middle" font-size="8.5" fill="#15803d">约 &lt;7 次/天</text>

              <rect x="88" y="20" width="80" height="34" rx="5" fill="#bbf7d0" stroke="#16a34a"/>
              <text x="128" y="34" text-anchor="middle" font-size="9.5" fill="#14532d" font-weight="700">偶尔 53~113s</text>
              <text x="128" y="47" text-anchor="middle" font-size="8.5" fill="#166534">约 7~15 次/天</text>

              <rect x="172" y="20" width="82" height="34" rx="5" fill="#fef3c7" stroke="#f59e0b"/>
              <text x="213" y="34" text-anchor="middle" font-size="9.5" fill="#92400e" font-weight="700">偏高 114~315s</text>
              <text x="213" y="47" text-anchor="middle" font-size="8.5" fill="#b45309">约 16~40 次/天</text>

              <rect x="258" y="20" width="76" height="34" rx="5" fill="#fee2e2" stroke="#ef4444"/>
              <text x="296" y="34" text-anchor="middle" font-size="9.5" fill="#991b1b" font-weight="700">重度 &gt;315s</text>
              <text x="296" y="47" text-anchor="middle" font-size="8.5" fill="#b91c1c">约 &gt;40 次/天</text>

              <line x1="170" y1="13" x2="170" y2="66" stroke="#0891b2" stroke-width="2" stroke-dasharray="3,2" class="svg-dash"/>
              <text x="170" y="10" text-anchor="middle" font-size="9.2" fill="#0e7490" font-weight="700">健康基线：约 ≤15 次/天 · ≤113s/天（折合 0.65 次/h）</text>
              <text x="86" y="79" text-anchor="middle" font-size="9.8" fill="#15803d" font-weight="700">← 对应 S0 正常 →</text>
              <text x="213" y="79" text-anchor="middle" font-size="9.8" fill="#b45309" font-weight="700">对应 S1</text>
              <text x="296" y="79" text-anchor="middle" font-size="9.8" fill="#dc2626" font-weight="700">对应 S2</text>
            </svg>
            <div style="font-size:12px;color:#155e75;line-height:1.55">参考国际项圈 <b>Whistle 4 档标准</b>：对用户直观展示<b>每天次数 + 总时长</b>（健康狗通常每天 <b>≤15 次、≤113 秒</b>）；算法底层同时用<b>「次/小时」</b>折算，解决狗狗每天佩戴 16h 与 24h 的时长差异。</div>
          </div>

          <div id="algo-self_base" class="diag-card" data-diag="self_base" style="background:linear-gradient(180deg,#f5f3ff 0%,#ffffff 100%);border-color:#ddd6fe">
            <div class="diag-head">
              <span style="font-weight:700;color:#6d28d9;font-size:13px">📏 尺子② 个人自身基线</span>
              <span style="display:flex;align-items:center;gap:6px">
                <span class="tag tag-gray" style="font-size:10.5px;background:#ede9fe;color:#6d28d9">近30天中位数</span>
                <span class="diag-zoom-hint">🔍 放大交互</span>
              </span>
            </div>
            <svg viewBox="0 0 320 76" style="width:100%;height:76px;display:block;margin:4px 0 6px">
              <text x="172" y="14" text-anchor="middle" font-size="10.5" fill="#d97706" font-weight="700">突然抬头 ↑</text>
              <text x="272" y="30" text-anchor="middle" font-size="10.5" fill="#15803d" font-weight="700">治疗回落 ↓</text>
              <line x1="10" y1="53" x2="310" y2="53" stroke="#7c3aed" stroke-width="1.8" stroke-dasharray="5,4" class="svg-dash"/>
              <polyline points="18,50 68,49 118,51 172,22 222,26 272,48" fill="none" stroke="#2563eb" stroke-width="2.5"/>
              <circle cx="172" cy="22" r="4.5" fill="#f59e0b" class="svg-pulse"/>
              <circle cx="272" cy="48" r="4.5" fill="#16a34a"/>
              <text x="14" y="69" font-size="10.5" fill="#6d28d9" font-weight="700">它自己平时水平（近30天中位数）</text>
            </svg>
            <div style="font-size:11.5px;color:#5b21b6;line-height:1.5">跟<b>它自己平时</b>比：专抓“平时安静突然恶化”以及“药浴/治疗后好转”。</div>
          </div>
        </div>`
            : ""
        }
        <div class="algo-grid3">
          <div id="algo-ema3" class="diag-card" data-diag="ema3">
            <div class="diag-head">
              <span style="font-weight:700;color:#0f172a;font-size:12.5px">📈 3天平滑抓挠频率</span>
              <span class="diag-zoom-hint">🔍 放大交互</span>
            </div>
            <svg viewBox="0 0 240 66" style="width:100%;height:66px;display:block;margin:4px 0 6px">
              <polyline points="14,46 62,14 114,44 166,18 220,26" fill="none" stroke="#cbd5e1" stroke-width="1.8" stroke-dasharray="4,3"/>
              <polyline points="14,44 62,34 114,32 166,26 220,24" fill="none" stroke="#f59e0b" stroke-width="2.8"/>
              <circle cx="220" cy="24" r="4" fill="#f59e0b" class="svg-pulse"/>
              <text x="120" y="61" text-anchor="middle" font-size="10" fill="#b45309" font-weight="700">橙线 = 近3天加权平滑真实走势</text>
            </svg>
            <div style="font-size:11.5px;color:#475569;line-height:1.5">把近 3 天频率加权平滑，过滤单天偶发波动，看清是真加重还是假波动。</div>
          </div>

          <div id="algo-bridge" class="diag-card" data-diag="bridge">
            <div class="diag-head">
              <span style="font-weight:700;color:#0f172a;font-size:12.5px">🔗 断联桥接连抓天数</span>
              <span class="diag-zoom-hint">🔍 放大交互</span>
            </div>
            <svg viewBox="0 0 240 66" style="width:100%;height:66px;display:block;margin:4px 0 6px">
              <rect x="6" y="20" width="44" height="22" rx="5" fill="#fee2e2" stroke="#ef4444"/><text x="28" y="35" text-anchor="middle" font-size="10" fill="#dc2626" font-weight="700">异常D1</text>
              <rect x="64" y="20" width="42" height="22" rx="5" fill="#f1f5f9" stroke="#94a3b8" stroke-dasharray="3,2" class="svg-blink"/><text x="85" y="35" text-anchor="middle" font-size="10" fill="#64748b" font-weight="700">断联</text>
              <rect x="120" y="20" width="44" height="22" rx="5" fill="#fee2e2" stroke="#ef4444"/><text x="142" y="35" text-anchor="middle" font-size="10" fill="#dc2626" font-weight="700">异常D2</text>
              <path d="M 50 20 Q 85 2 120 20" fill="none" stroke="#16a34a" stroke-width="2.2" stroke-dasharray="4,3" class="svg-dash"/>
              <text x="176" y="35" text-anchor="middle" font-size="12" fill="#64748b">→</text>
              <rect x="186" y="18" width="48" height="26" rx="5" fill="#dcfce7" stroke="#16a34a" stroke-width="1.5"/>
              <text x="210" y="35" text-anchor="middle" font-size="10.5" fill="#166534" font-weight="700">连2天</text>
              <text x="120" y="61" text-anchor="middle" font-size="10" fill="#15803d" font-weight="700">中间断联 ≤2 天自动桥接不归零</text>
            </svg>
            <div style="font-size:11.5px;color:#475569;line-height:1.5">统计连续多天高频抓挠；中途若短时间断联 1~2 天不断链，防漏报持续患病狗。</div>
          </div>
        </div>

      </div>`
      : "";

  // Care/Treatment before-after summary (strictly filtered to dogs in this report!)
  const relevantCareEvents = careEvents.filter((ev) =>
    dogRoster.some((d) => careMatchesDog(ev, d.dog, d.site)),
  );
  const rowsByDog = new Map<string, SkinDailyResultRow[]>();
  for (const r of dailyRows) {
    if (r.wear_hours < 4) continue;
    const arr = rowsByDog.get(r.dog_name) ?? [];
    arr.push(r);
    rowsByDog.set(r.dog_name, arr);
  }
  for (const arr of rowsByDog.values()) arr.sort((a, b) => a.date.localeCompare(b.date));

  const careRowsHtml = relevantCareEvents
    .slice(0, 15)
    .map((ev) => {
      const targetDogs = dogRoster.filter((d) => careMatchesDog(ev, d.dog, d.site));
      const deltas: string[] = [];
      for (const td of targetDogs) {
        const list = rowsByDog.get(td.dog) || [];
        const bef = list.filter((r) => r.date < ev.date).slice(-3);
        const aft = list.filter((r) => r.date > ev.date).slice(0, 3);
        if (bef.length > 0 && aft.length > 0) {
          const bAvg = bef.reduce((s, r) => s + r.scratch_per_h, 0) / bef.length;
          const aAvg = aft.reduce((s, r) => s + r.scratch_per_h, 0) / aft.length;
          if (bAvg > 0.05) {
            const pct = Math.round(((aAvg - bAvg) / bAvg) * 100);
            const cls = pct <= -15 ? "good" : pct >= 15 ? "bad" : "flat";
            deltas.push(`<span class="delta-pill ${cls}">${esc(td.dog)} ${pct > 0 ? `+${pct}%` : `${pct}%`}</span>`);
          }
        }
      }
      const targetText = ev.scope_type === "site" ? `场地：${ev.site}` : `狗：${(ev.dogs || []).join("、")}`;
      return `<tr>
        <td>${esc(ev.date)}</td>
        <td>${esc(CARE_LABELS[ev.category] || ev.category)}</td>
        <td>${esc(targetText)}</td>
        <td><b>${esc(ev.title)}</b>${ev.note ? `<div class="muted" style="font-size:11px">${esc(ev.note)}</div>` : ""}</td>
        <td>${deltas.length > 0 ? deltas.join(" ") : '<span class="muted">观察中 / 数据不足</span>'}</td>
      </tr>`;
    })
    .join("");

  const s0Cnt = cm && cm.length === 3 ? (cm[0]?.[0] || 0) + (cm[0]?.[1] || 0) + (cm[0]?.[2] || 0) : dogRoster.reduce((a, d) => a + d.s0, 0);
  const s1Cnt = cm && cm.length === 3 ? (cm[1]?.[0] || 0) + (cm[1]?.[1] || 0) + (cm[1]?.[2] || 0) : dogRoster.reduce((a, d) => a + d.s1, 0);
  const s2Cnt = cm && cm.length === 3 ? (cm[2]?.[0] || 0) + (cm[2]?.[1] || 0) + (cm[2]?.[2] || 0) : dogRoster.reduce((a, d) => a + d.s2, 0);
  const tierTot = Math.max(1, s0Cnt + s1Cnt + s2Cnt);
  const s0Pct = Math.round((s0Cnt / tierTot) * 100);
  const s1Pct = Math.round((s1Cnt / tierTot) * 100);
  const s2Pct = Math.max(0, 100 - s0Pct - s1Pct);
  const s1Scarce = s1Pct < 20 || s1Cnt < 30;
  const s1NoticeHtml = `
  <div id="sec-dist" class="card" style="padding:12px 16px">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px">
      <div style="font-weight:700;font-size:13px;color:#111827">📊 评测样本三档分布（${cm ? "兽医真值" : "模型预测"} · 共 ${s0Cnt + s1Cnt + s2Cnt} 天）</div>
      ${
        s1Scarce
          ? `<span class="tag tag-orange" style="font-size:11.5px;padding:2px 9px">⚠️ S1 轻度仅 ${s1Cnt} 天（${s1Pct}%），数据稀缺，需重点补采 4~5 只 S1 狗</span>`
          : `<span class="tag tag-green">三档样本分布均衡</span>`
      }
    </div>
    <div style="display:flex;height:22px;border-radius:6px;overflow:hidden;font-size:11px;font-weight:700;color:#fff;background:#f1f5f9">
      ${s0Cnt > 0 ? `<div style="width:${Math.max(6, s0Pct)}%;background:#22c55e;display:flex;align-items:center;justify-content:center">S0 正常 ${s0Cnt}天 (${s0Pct}%)</div>` : ""}
      ${s1Cnt > 0 ? `<div style="width:${Math.max(8, s1Pct)}%;background:#f59e0b;display:flex;align-items:center;justify-content:center">S1 ${s1Cnt}天 (${s1Pct}%)</div>` : ""}
      ${s2Cnt > 0 ? `<div style="width:${Math.max(6, s2Pct)}%;background:#ef4444;display:flex;align-items:center;justify-content:center">S2 重度 ${s2Cnt}天 (${s2Pct}%)</div>` : ""}
    </div>
  </div>`;

  const pmRep = evalRes.reports.find((r) => r.model_id === "pm_rule") || null;
  const pmAccStr = pmRep?.gt_metrics ? pctStr(pmRep.gt_metrics.accuracy) : null;
  const execSummaryHtml = `
  <div id="sec-summary" style="background:linear-gradient(90deg,#eff6ff 0%,#f0fdf4 100%);border:1px solid #bfdbfe;border-radius:10px;padding:13px 16px;margin-bottom:16px">
    <div style="font-weight:700;font-size:14px;color:#1e3a8a;margin-bottom:10px">🎯 30 秒看懂核心结论</div>
    <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px">
      <div style="background:#fff;border:1px solid #dbeafe;border-left:4px solid #1677ff;border-radius:8px;padding:10px 12px;font-size:12.5px;line-height:1.55;color:#1f2937">
        <div style="font-weight:700;color:#1d4ed8;margin-bottom:4px">① 准不准</div>
        对标兽医看照片结论，AI 整体准确率 <b style="color:#1677ff">${pctStr(gt?.accuracy)}</b>${pmAccStr ? `（传统规则仅 ${pmAccStr}）` : ""}；重度检出 <b style="color:#16a34a">${pctStr(gt?.s2_recall)}</b>，健康狗误报仅 <b style="color:#ea580c">${pctStr(gt?.s0_fp_rate)}</b>。
      </div>
      <div style="background:#fff;border:1px solid #d1fae5;border-left:4px solid #16a34a;border-radius:8px;padding:10px 12px;font-size:12.5px;line-height:1.55;color:#1f2937">
        <div style="font-weight:700;color:#15803d;margin-bottom:4px">② 稳不稳</div>
        即使项圈蓝牙断连丢包 <b>${evalRes.disconnect_drop_pct}%</b>、抓挠识别波动 <b>±${evalRes.upstream_noise_pct}%</b>，模型结论依然保持 <b style="color:#1677ff">${primaryReport?.disconnect_consistency_pct !== null && primaryReport?.disconnect_consistency_pct !== undefined ? `${primaryReport.disconnect_consistency_pct.toFixed(1)}%` : "高度"}</b> 一致。
      </div>
      <div style="background:#fff;border:1px solid #fde68a;border-left:4px solid #f59e0b;border-radius:8px;padding:10px 12px;font-size:12.5px;line-height:1.55;color:#1f2937">
        <div style="font-weight:700;color:#b45309;margin-bottom:4px">③ 下一步</div>
        ${s1Scarce ? `当前 <b>S1 轻度</b>样本偏少（仅 ${s1Cnt} 天），补采 4~5 只轻度狗后早期预警会更准。` : "三档样本结构较均衡，可持续扩大更多品种与体型验证。"}
      </div>
    </div>
  </div>`;

  const hasHeatSec = heatDates.length > 0 && heatDogs.length > 0;
  const hasCareSec = relevantCareEvents.length > 0;
  const CN_NUM = ["一", "二", "三", "四", "五", "六"];
  let _secIdx = 0;
  const nCompare = CN_NUM[_secIdx++];
  const nHeat = hasHeatSec ? CN_NUM[_secIdx++] : "";
  const nCare = hasCareSec ? CN_NUM[_secIdx++] : "";
  const nSplit = CN_NUM[_secIdx++];

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(title)}</title>
<style>
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body { margin: 0; padding: 20px 24px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: #f5f7fa; color: #1f2937; font-size: 13px; line-height: 1.55; }
  .layout { max-width: none; width: 100%; margin: 0 auto; display: flex; gap: 18px; align-items: flex-start; }
  .toc { width: 212px; flex-shrink: 0; position: sticky; top: 18px; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 14px 12px; }
  .toc-title { font-size: 12px; font-weight: 700; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 8px 6px; }
  .toc a { display: block; padding: 6px 9px; border-radius: 6px; color: #374151; text-decoration: none; font-size: 12px; margin-bottom: 2px; transition: all 0.15s; border-left: 3px solid transparent; }
  .toc a:hover { background: #f1f5f9; color: #1677ff; }
  .toc a.active { background: #eff6ff; color: #1677ff; font-weight: 700; border-left-color: #1677ff; }
  .toc a.sub { padding-left: 20px; font-size: 11.5px; color: #6b7280; }
  .wrap { flex: 1; min-width: 0; }
  @media (max-width: 1024px) { .toc { display: none; } }
  .header { background: linear-gradient(135deg, #0f172a 0%, #1e3a8a 100%); color: #fff; padding: 22px 26px; border-radius: 12px; margin-bottom: 18px; display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
  .header h1 { margin: 0 0 8px; font-size: 21px; font-weight: 700; }
  .meta-line { font-size: 12px; color: rgba(255,255,255,0.82); display: flex; gap: 14px; flex-wrap: wrap; }
  .print-btn { background: rgba(255,255,255,0.16); color: #fff; border: 1px solid rgba(255,255,255,0.35); padding: 7px 14px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: 600; }
  .print-btn:hover { background: rgba(255,255,255,0.26); }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 14px 16px; }
  .kpi-label { font-size: 12px; color: #6b7280; margin-bottom: 4px; }
  .kpi-val { font-size: 24px; font-weight: 700; color: #111827; }
  .kpi-val.blue { color: #1677ff; }
  .kpi-val.green { color: #16a34a; }
  .kpi-val.orange { color: #ea580c; }
  .kpi-sub { font-size: 11px; color: #9ca3af; margin-top: 2px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 16px 18px; margin-bottom: 16px; }
  .card h2 { margin: 0 0 12px; font-size: 15px; font-weight: 700; color: #111827; border-left: 4px solid #1677ff; padding-left: 10px; }
  .card h3 { margin: 0 0 10px; font-size: 14px; font-weight: 600; color: #1f2937; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media (max-width: 860px) { .grid2 { grid-template-columns: 1fr; } }
  .info-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px 16px; font-size: 12px; }
  .info-item b { color: #374151; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border-bottom: 1px solid #edf0f5; padding: 7px 8px; text-align: left; }
  th { background: #f8fafc; font-weight: 600; color: #475569; white-space: nowrap; }
  tr.primary-row { background: #eff6ff; }
  .tag { display: inline-block; padding: 1px 7px; border-radius: 4px; font-size: 11px; font-weight: 600; }
  .tag-blue { background: #e6f4ff; color: #1677ff; }
  .tag-green { background: #f6ffed; color: #389e0d; }
  .tag-orange { background: #fff7e6; color: #d46b08; }
  .tag-red { background: #fff1f0; color: #cf1322; }
  .tag-gray { background: #f3f4f6; color: #4b5563; }
  .muted { color: #6b7280; }
  .cm-table th, .cm-table td { text-align: center; border: 1px solid #e5e7eb; padding: 8px; }
  .cm-ok { background: #dcfce7; color: #166534; }
  .cm-err { background: #fee2e2; color: #991b1b; }
  .cm-zero { color: #9ca3af; }
  .feat-list { display: flex; flex-direction: column; gap: 8px; }
  .feat-row { display: flex; align-items: center; gap: 10px; font-size: 12px; }
  .feat-name { width: 192px; flex-shrink: 0; color: #374151; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .feat-bar-wrap { flex: 1; height: 10px; background: #f1f5f9; border-radius: 5px; overflow: hidden; }
  .feat-bar { height: 100%; background: linear-gradient(90deg, #1677ff, #36cfc9); border-radius: 5px; transition: width 0.5s ease; }
  .feat-val { width: 48px; text-align: right; font-weight: 600; color: #1677ff; }
  .algo-grid3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
  @media (max-width: 960px) { .algo-grid3 { grid-template-columns: 1fr; } }
  .diag-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 9px; padding: 11px 13px; cursor: pointer; transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease; position: relative; }
  .diag-card:hover { transform: translateY(-2px); box-shadow: 0 8px 20px rgba(22, 119, 255, 0.12); border-color: #60a5fa !important; }
  .diag-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 4px; flex-wrap: wrap; }
  .diag-zoom-hint { font-size: 10.5px; color: #1677ff; background: rgba(22, 119, 255, 0.08); padding: 1px 7px; border-radius: 10px; font-weight: 600; transition: background 0.15s, color 0.15s; white-space: nowrap; }
  .diag-card:hover .diag-zoom-hint { background: #1677ff; color: #fff; }
  @keyframes svgPulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.45; transform: scale(1.22); } }
  @keyframes svgDash { to { stroke-dashoffset: -18; } }
  @keyframes svgBlink { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
  @keyframes svgScan { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(5px); } }
  @keyframes svgGlow { 0%, 100% { filter: drop-shadow(0 0 0 rgba(37,99,235,0)); } 50% { filter: drop-shadow(0 0 4px rgba(37,99,235,0.45)); } }
  .svg-pulse { transform-box: fill-box; transform-origin: center; animation: svgPulse 2.2s ease-in-out infinite; }
  .svg-dash { animation: svgDash 1.8s linear infinite; }
  .svg-blink { animation: svgBlink 2.4s ease-in-out infinite; }
  .svg-scan { animation: svgScan 2.6s ease-in-out infinite; }
  .svg-glow { animation: svgGlow 2.4s ease-in-out infinite; }
  /* Interactive Lightbox Modal */
  .dmodal-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.62); backdrop-filter: blur(4px); z-index: 9999; display: none; align-items: center; justify-content: center; padding: 20px; }
  .dmodal-backdrop.open { display: flex; }
  .dmodal { background: #fff; border-radius: 14px; width: 94vw; max-width: 1380px; max-height: 94vh; overflow-y: auto; box-shadow: 0 24px 60px rgba(15, 23, 42, 0.35); animation: dmodalIn 0.18s ease-out; }
  .dmodal-tabs { display: flex; gap: 8px; margin-bottom: 14px; padding: 5px; background: #f1f5f9; border-radius: 10px; }
  .dmodal-tab { flex: 1; border: none; background: transparent; color: #475569; padding: 10px 14px; border-radius: 8px; font-size: 14.5px; font-weight: 700; cursor: pointer; transition: all 0.15s; }
  .dmodal-tab:hover { color: #0f172a; }
  .dmodal-tab.active { background: #fff; color: #1677ff; box-shadow: 0 2px 8px rgba(15, 23, 42, 0.08); }
  .dmodal-zoombar { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin-bottom: 10px; font-size: 12.5px; color: #64748b; }
  .dmodal-orig-scroll { overflow-x: auto; background: #fafcff; border: 1px solid #dbeafe; border-radius: 10px; padding: 20px; margin-bottom: 14px; }
  @keyframes dmodalIn { from { opacity: 0; transform: scale(0.95) translateY(8px); } to { opacity: 1; transform: scale(1) translateY(0); } }
  .dmodal-head { display: flex; justify-content: space-between; align-items: center; padding: 16px 24px; border-bottom: 1px solid #e5e7eb; background: #f8fafc; border-radius: 14px 14px 0 0; }
  .dmodal-title { font-size: 18px; font-weight: 700; color: #0f172a; }
  .dmodal-close { border: none; background: #e2e8f0; color: #334155; width: 34px; height: 34px; border-radius: 50%; cursor: pointer; font-size: 20px; line-height: 1; display: flex; align-items: center; justify-content: center; }
  .dmodal-close:hover { background: #cbd5e1; color: #0f172a; }
  .dmodal-body { padding: 20px 26px 26px; }
  .dmodal-ctrl { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; background: #f1f5f9; padding: 12px 16px; border-radius: 9px; margin-bottom: 14px; font-size: 13.5px; color: #1e293b; }
  .dmodal-btn { border: 1px solid #cbd5e1; background: #fff; color: #334155; padding: 6px 14px; border-radius: 6px; cursor: pointer; font-size: 13px; font-weight: 600; transition: all 0.15s; }
  .dmodal-btn:hover { border-color: #1677ff; color: #1677ff; }
  .dmodal-btn.active { background: #1677ff; border-color: #1677ff; color: #fff; }
  .dmodal-stage { background: #fafcff; border: 1px solid #dbeafe; border-radius: 10px; padding: 16px; margin-bottom: 14px; }
  .dmodal-note { background: #f8fafc; border-left: 4px solid #1677ff; border-radius: 6px; padding: 13px 16px; font-size: 14.5px; color: #334155; line-height: 1.75; }
  .heat-wrap { overflow-x: auto; cursor: grab; user-select: none; padding-bottom: 6px; border: 1px solid #edf0f5; border-radius: 8px; }
  .heat-wrap.dragging { cursor: grabbing; }
  .heat-table { border-collapse: separate; border-spacing: 2px; min-width: max-content; }
  .heat-table th, .heat-table td { border: none; padding: 2px; text-align: center; font-size: 10px; }
  .heat-table th.st-col1, .heat-table td.st-col1 { position: sticky; left: 0; z-index: 4; background: #fff; min-width: 84px; max-width: 84px; text-align: left; padding: 2px 6px; }
  .heat-table th.st-col2, .heat-table td.st-col2 { position: sticky; left: 84px; z-index: 4; background: #fff; min-width: 70px; max-width: 70px; text-align: left; padding: 2px 6px; }
  .heat-table th.st-col3, .heat-table td.st-col3 { position: sticky; left: 154px; z-index: 4; background: #fff; min-width: 38px; max-width: 38px; text-align: center; padding: 2px 4px; box-shadow: 3px 0 6px -2px rgba(15, 23, 42, 0.12); }
  .heat-table th.st-col1, .heat-table th.st-col2, .heat-table th.st-col3 { background: #f8fafc; z-index: 5; }
  .heat-table td.dog-col { font-weight: 600; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .dog-jump { color: #1d4ed8; cursor: pointer; text-decoration: underline dotted rgba(29, 78, 216, 0.45); }
  .dog-jump:hover { color: #1677ff; text-decoration: underline; }
  .heat-table td.meta-col { font-size: 10px; color: #6b7280; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .heat-bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
  .heat-jumps { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
  .hjump-btn { border: 1px solid #cbd5e1; background: #fff; color: #334155; padding: 2px 9px; border-radius: 5px; font-size: 11px; font-weight: 600; cursor: pointer; transition: all 0.14s; }
  .hjump-btn:hover { border-color: #1677ff; color: #1677ff; background: #eff6ff; }
  .hjump-btn.primary { background: #eff6ff; border-color: #93c5fd; color: #1d4ed8; }
  .hcell { position: relative; height: 20px; min-width: 22px; border-radius: 3px; color: #fff; font-weight: 600; display: flex; align-items: center; justify-content: center; font-size: 10px; }
  .hcell.empty { background: #f1f5f9; color: #cbd5e1; }
  .hcell-click { cursor: pointer; transition: transform 0.12s ease, box-shadow 0.12s ease; }
  .hcell-click:hover { transform: scale(1.16); z-index: 3; box-shadow: 0 2px 8px rgba(15, 23, 42, 0.28); }
  .hcell-cmp { position: relative; min-width: 46px; padding: 3px 3px 2px; border-radius: 5px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; background: #f8fafc; border: 1px solid #e2e8f0; }
  .hcell-cmp.is-match { background: #f0fdf4; border-color: #86efac; }
  .hcell-cmp.is-miss { background: #fef2f2; border: 2px solid #ef4444; box-shadow: 0 0 0 1px rgba(239,68,68,0.18); }
  .hcell-cmp.empty { min-width: 30px; min-height: 36px; background: #f8fafc; color: #cbd5e1; font-size: 10px; border-color: #f1f5f9; }
  .hcmp-ai { display: inline-block; width: 100%; text-align: center; border-radius: 3px; color: #fff; font-size: 10px; font-weight: 700; line-height: 15px; padding: 0 2px; }
  .hcmp-gt { font-size: 9.5px; font-weight: 700; line-height: 13px; white-space: nowrap; }
  .hcmp-gt.ok { color: #15803d; }
  .hcmp-gt.bad { color: #dc2626; }
  .hcmp-gt.none { color: #94a3b8; font-weight: 500; }
  .test-dog-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 10px; margin: 8px 0 12px; }
  .td-card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 9px 11px; background: #f8fafc; }
  .td-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 5px; }
  .td-miss-chip { display: inline-block; font-size: 10.5px; padding: 1px 6px; border-radius: 4px; background: #fee2e2; color: #b91c1c; border: 1px solid #fca5a5; cursor: pointer; margin: 2px 4px 0 0; font-weight: 600; }
  .td-miss-chip:hover { background: #fecaca; }
  details.fold-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; margin-bottom: 16px; overflow: hidden; }
  details.fold-card > summary { list-style: none; cursor: pointer; padding: 12px 18px; display: flex; justify-content: space-between; align-items: center; gap: 10px; background: #f8fafc; user-select: none; }
  details.fold-card > summary::-webkit-details-marker { display: none; }
  details.fold-card > summary:hover { background: #f1f5f9; }
  details.fold-card .fold-arrow { font-size: 12px; color: #64748b; transition: transform 0.18s; }
  details.fold-card[open] .fold-arrow { transform: rotate(90deg); }
  details.fold-card .fold-body { padding: 12px 18px 16px; border-top: 1px solid #e5e7eb; }
  .term-pop { display: inline-flex; align-items: center; gap: 2px; cursor: pointer; border-bottom: 1px dashed #3b82f6; color: inherit; transition: color 0.14s, background 0.14s; border-radius: 3px; padding: 0 2px; }
  .term-pop:hover { color: #1d4ed8; background: #eff6ff; }
  .term-q { display: inline-flex; align-items: center; justify-content: center; width: 13px; height: 13px; border-radius: 50%; background: #dbeafe; color: #1d4ed8; font-size: 9px; font-weight: 800; line-height: 1; }
  .term-chip-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 10px 0 14px; padding: 7px 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; font-size: 11.5px; }
  .term-chip { display: inline-flex; align-items: center; gap: 3px; padding: 2px 8px; border-radius: 999px; background: #fff; border: 1px solid #cbd5e1; color: #1e3a8a; font-size: 11px; font-weight: 600; cursor: pointer; transition: all 0.14s; }
  .term-chip:hover { border-color: #2563eb; background: #eff6ff; color: #1d4ed8; transform: translateY(-1px); }
  .ev-photo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(128px, 1fr)); gap: 10px; margin-top: 10px; }
  .ev-photo-card { position: relative; border-radius: 8px; overflow: hidden; border: 2px solid #e2e8f0; background: #0f172a; cursor: zoom-in; aspect-ratio: 4/3; }
  .ev-photo-card.is-ev { border-color: #f59e0b; box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.25); }
  .ev-photo-card img { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 0.2s; }
  .ev-photo-card:hover img { transform: scale(1.05); }
  .ev-photo-badge { position: absolute; top: 4px; left: 4px; background: #f59e0b; color: #fff; font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 4px; }
  .pzoom-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.86); z-index: 10050; display: none; align-items: center; justify-content: center; padding: 24px; cursor: zoom-out; }
  .pzoom-backdrop.open { display: flex; }
  .pzoom-backdrop img { max-width: 94vw; max-height: 92vh; border-radius: 8px; box-shadow: 0 12px 48px rgba(0, 0, 0, 0.6); }
  .cdot { position: absolute; top: -2px; right: -2px; width: 6px; height: 6px; border-radius: 50%; background: #06b6d4; border: 1px solid #fff; }
  .legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 11px; color: #4b5563; margin-bottom: 8px; }
  .legend span { display: inline-flex; align-items: center; gap: 4px; }
  .lbox { width: 11px; height: 11px; border-radius: 2px; display: inline-block; }
  .delta-pill { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-weight: 600; margin: 1px 2px; }
  .delta-pill.good { background: #dcfce7; color: #166534; }
  .delta-pill.bad { background: #fee2e2; color: #991b1b; }
  .delta-pill.flat { background: #fef9c3; color: #854d0e; }
  .footer { text-align: center; font-size: 11px; color: #9ca3af; margin-top: 16px; }
  .hdr-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .theme-btn { background: #1e293b; color: #f8fafc; border: 1px solid #334155; padding: 6px 12px; border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer; transition: all 0.15s; white-space: nowrap; }
  .theme-btn:hover { background: #334155; border-color: #60a5fa; }

  /* 🌙 Dark Mode (Default) — Cohesive High-Contrast Slate Theme */
  html.dark body { background: #0b1120; color: #e2e8f0; }
  html.dark .header { border-bottom-color: #1e293b; }
  html.dark .header h1 { color: #f8fafc; }
  html.dark .meta-line, html.dark .muted, html.dark .kpi-sub, html.dark .legend, html.dark .footer { color: #94a3b8 !important; }
  html.dark .card, html.dark details.fold-card, html.dark .toc, html.dark .kpi {
    background: #111827 !important;
    border-color: #1f2937 !important;
    color: #e2e8f0 !important;
    box-shadow: 0 4px 18px rgba(0,0,0,0.35);
  }
  html.dark .card h2, html.dark .card h3, html.dark .toc-title, html.dark details.fold-card > summary strong { color: #f1f5f9 !important; }
  html.dark details.fold-card > summary { background: #162033 !important; }
  html.dark details.fold-card > summary:hover { background: #1e293b !important; }
  html.dark details.fold-card .fold-body { border-top-color: #1f2937 !important; }

  /* Sidebar TOC */
  html.dark .toc a { color: #cbd5e1; }
  html.dark .toc a:hover { background: #1e293b; color: #93c5fd; }
  html.dark .toc a.active { background: #172554; color: #93c5fd; border-left-color: #3b82f6; }

  /* 30s Executive Summary (#sec-summary) */
  html.dark #sec-summary {
    background: linear-gradient(135deg, #0f172a 0%, #131f35 100%) !important;
    border-color: #24344d !important;
    color: #e2e8f0 !important;
  }
  html.dark #sec-summary > div:first-child { color: #93c5fd !important; }
  html.dark #sec-summary > div:nth-child(2) > div {
    background: #162033 !important;
    border-color: #293850 !important;
    color: #cbd5e1 !important;
  }
  html.dark #sec-summary > div:nth-child(2) > div > div:first-child { color: #f1f5f9 !important; }
  html.dark #sec-summary b { color: #f8fafc; }
  html.dark #sec-summary span[style*="#1677ff"], html.dark #sec-summary b[style*="#1677ff"] { color: #60a5fa !important; }
  html.dark #sec-summary span[style*="#16a34a"], html.dark #sec-summary b[style*="#16a34a"], html.dark #sec-summary span[style*="#15803d"] { color: #4ade80 !important; }
  html.dark #sec-summary span[style*="#d97706"], html.dark #sec-summary b[style*="#d97706"], html.dark #sec-summary span[style*="#b45309"] { color: #fbbf24 !important; }
  html.dark #sec-summary span[style*="#dc2626"], html.dark #sec-summary b[style*="#dc2626"] { color: #f87171 !important; }
  html.dark #sec-faq .faq-item { background: #1e293b !important; border-color: #334155 !important; }
  html.dark #sec-faq .faq-q { color: #f8fafc !important; }
  html.dark #sec-faq .faq-a { color: #cbd5e1 !important; }
  html.dark #sec-faq .faq-box { background: #0f172a !important; border-color: #334155 !important; }
  html.dark #sec-faq input, html.dark #sec-faq textarea { background: #1e293b !important; color: #f1f5f9 !important; border-color: #475569 !important; }
  /* Live animated FAQ micro-graphics */
  @keyframes faqPulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: .45; transform: scale(1.12); } }
  @keyframes faqSlideX { 0% { transform: translateX(0); } 50% { transform: translateX(108px); } 100% { transform: translateX(0); } }
  @keyframes faqScan { 0% { transform: translateX(0); opacity: .2; } 12% { opacity: .95; } 88% { opacity: .95; } 100% { transform: translateX(255px); opacity: .2; } }
  @keyframes faqStep1 { 0%,24% { opacity: 1; } 25%,100% { opacity: .28; } }
  @keyframes faqStep2 { 0%,24% { opacity: .28; } 25%,49% { opacity: 1; } 50%,100% { opacity: .28; } }
  @keyframes faqStep3 { 0%,49% { opacity: .28; } 50%,74% { opacity: 1; } 75%,100% { opacity: .28; } }
  @keyframes faqStep4 { 0%,74% { opacity: .28; } 75%,100% { opacity: 1; } }
  @keyframes faqFill { 0% { width: 22px; fill: #94a3b8; } 45% { width: 92px; fill: #f59e0b; } 85%,100% { width: 170px; fill: #22c55e; } }
  @keyframes faqDash { to { stroke-dashoffset: -28; } }
  /* Enhanced collapsible TOC sidebar with unmistakable L1 vs L2 contrast */
  .toc { width: 244px !important; max-height: calc(100vh - 32px) !important; overflow-y: auto !important; padding: 12px 10px !important; border-width: 1.5px !important; box-shadow: 0 8px 28px rgba(15,23,42,0.12) !important; }
  .toc-head { display: flex; align-items: center; justify-content: space-between; padding-bottom: 8px; margin-bottom: 8px; border-bottom: 2px solid #2563eb; }
  .toc-title { font-size: 14px !important; font-weight: 800 !important; letter-spacing: 0.4px; margin: 0 !important; padding: 0 !important; border: none !important; color: #1e3a8a !important; }
  .toc-all-btn { font-size: 11px; padding: 2px 7px; border-radius: 5px; border: 1px solid #cbd5e1; background: #fff; color: #475569; cursor: pointer; }
  .toc-all-btn:hover { border-color: #3b82f6; color: #1d4ed8; }
  .toc a { display: flex !important; align-items: center; justify-content: space-between; font-size: 13px !important; font-weight: 700 !important; padding: 7px 10px !important; border-radius: 7px !important; margin: 5px 0 0 !important; background: #eff6ff !important; color: #1e3a8a !important; border: 1px solid #bfdbfe !important; border-left: 4px solid #2563eb !important; transition: all .15s !important; text-decoration: none !important; }
  .toc a:hover { background: #dbeafe !important; }
  .toc a.active { background: #2563eb !important; color: #ffffff !important; border-color: #1d4ed8 !important; border-left-color: #1e3a8a !important; }
  .toc details.toc-grp { margin: 5px 0 0; }
  .toc details.toc-grp > summary { list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 13px; font-weight: 700; padding: 7px 10px; border-radius: 7px; background: #eff6ff; color: #1e3a8a; border: 1px solid #bfdbfe; border-left: 4px solid #2563eb; cursor: pointer; user-select: none; transition: all .15s; }
  .toc details.toc-grp > summary::-webkit-details-marker { display: none; }
  .toc details.toc-grp > summary:hover { background: #dbeafe; }
  .toc details.toc-grp[open] > summary { border-radius: 7px 7px 0 0; background: #dbeafe; }
  .toc .toc-caret { font-size: 11px; opacity: 0.85; transition: transform .15s; display: inline-block; }
  .toc details.toc-grp[open] .toc-caret { transform: rotate(90deg); }
  .toc .toc-cnt { font-size: 10.5px; font-weight: 700; padding: 0 6px; border-radius: 99px; background: rgba(37,99,235,0.14); color: #1d4ed8; }
  .toc .toc-sublist { padding: 4px 4px 6px 8px; background: #f8fafc; border: 1px solid #e2e8f0; border-top: none; border-radius: 0 0 7px 7px; }
  .toc a.toc-subhdr { display: block !important; font-size: 11.5px !important; font-weight: 700 !important; color: #475569 !important; padding: 6px 6px 3px !important; margin: 4px 0 1px !important; border: none !important; background: transparent !important; border-radius: 5px !important; letter-spacing: 0.2px; cursor: pointer; }
  .toc a.toc-subhdr:hover { color: #1d4ed8 !important; background: rgba(37,99,235,0.08) !important; }
  html.dark .toc a.toc-subhdr { color: #94a3b8 !important; }
  html.dark .toc a.toc-subhdr:hover { color: #93c5fd !important; background: rgba(59,130,246,0.14) !important; }
  .toc details.toc-grp.has-active > summary { background: #2563eb !important; color: #ffffff !important; border-color: #1d4ed8 !important; }
  .toc details.toc-grp.has-active > summary .toc-cnt { background: rgba(255,255,255,0.22) !important; color: #ffffff !important; }
  .toc a.sub { display: block !important; font-size: 11.8px !important; font-weight: 500 !important; padding: 4px 8px 4px 10px !important; margin: 1px 0 !important; background: transparent !important; color: #475569 !important; border: none !important; border-left: 2px solid #cbd5e1 !important; border-radius: 0 5px 5px 0 !important; }
  .toc a.sub:hover { background: rgba(37,99,235,0.08) !important; color: #1d4ed8 !important; border-left-color: #3b82f6 !important; }
  .toc a.sub.active { background: rgba(37,99,235,0.14) !important; color: #1d4ed8 !important; border-left-color: #2563eb !important; font-weight: 700 !important; }
  html.dark .toc { background: #0f172a !important; border-color: #334155 !important; }
  html.dark .toc-head { border-bottom-color: #3b82f6; }
  html.dark .toc-title { color: #93c5fd !important; }
  html.dark .toc-all-btn { background: #1e293b; color: #cbd5e1; border-color: #475569; }
  html.dark .toc a, html.dark .toc details.toc-grp > summary { background: #1e293b !important; color: #f1f5f9 !important; border-color: #334155 !important; border-left-color: #60a5fa !important; }
  html.dark .toc a:hover, html.dark .toc details.toc-grp > summary:hover { background: #273549 !important; }
  html.dark .toc a.active { background: #2563eb !important; color: #ffffff !important; border-color: #3b82f6 !important; border-left-color: #93c5fd !important; }
  html.dark .toc .toc-cnt { background: rgba(96,165,250,0.2); color: #93c5fd; }
  html.dark .toc .toc-sublist { background: #0b1220; border-color: #1e293b; }
  html.dark .toc a.sub { color: #94a3b8 !important; background: transparent !important; border: none !important; border-left: 2px solid #334155 !important; }
  html.dark .toc a.sub:hover { color: #e2e8f0 !important; background: rgba(59,130,246,0.14) !important; border-left-color: #60a5fa !important; }
  html.dark .toc a.sub.active { color: #93c5fd !important; background: rgba(59,130,246,0.22) !important; border-left-color: #60a5fa !important; }
  /* Enlarge ALL diagrams & captions inside #sec-algo so every chart is big and readable without zooming */
  #sec-algo .algo-grid3,
  #sec-algo .fold-body > div[style*="grid-template-columns:repeat(2"],
  #sec-algo div[style*="grid-template-columns:repeat(2"] { grid-template-columns: 1fr !important; gap: 16px !important; }
  #sec-algo .diag-card { padding: 16px 20px !important; border-radius: 12px !important; scroll-margin-top: 18px !important; }
  #sec-algo .diag-head > span:first-child { font-size: 15px !important; font-weight: 800 !important; }
  #sec-algo .diag-card svg { width: 100% !important; max-width: 1200px !important; height: auto !important; min-height: 96px !important; max-height: 220px !important; display: block !important; margin: 8px auto 10px !important; }
  #sec-algo .diag-card > div:last-child { font-size: 13px !important; line-height: 1.65 !important; }
  /* Larger, easier-to-read animated FAQ cards (no need to zoom!) */
  #sec-faq .faq-grid { display: grid; grid-template-columns: 1fr; gap: 14px; margin-bottom: 14px; }
  #sec-faq .faq-card { border-radius: 12px; padding: 14px 18px; border: 1px solid #cbd5e1; background: #ffffff; cursor: pointer; transition: transform .15s, box-shadow .15s; scroll-margin-top: 18px; }
  #sec-faq .faq-card:hover { transform: translateY(-1px); box-shadow: 0 8px 22px rgba(37,99,235,0.14); }
  #sec-faq .faq-title { font-size: 15px; font-weight: 800; color: #0f172a; margin: 0 0 6px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  #sec-faq .faq-one { font-size: 13.5px; color: #334155; margin: 0 0 10px; line-height: 1.55; }
  /* Real data-driven live simulation boxes (big, crisp, meaningful step-by-step motion) */
  .live-sim-box { border-radius: 10px; padding: 14px 16px; background: rgba(148,163,184,0.08); border: 1px solid rgba(148,163,184,0.22); min-height: 118px; }
  html.dark .live-sim-box { background: rgba(15,23,42,0.78) !important; border-color: #334155 !important; }
  .sim-bar-row { display: flex; align-items: flex-end; gap: 10px; height: 74px; padding: 6px 8px 0; }
  .sim-col { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 4px; transition: all .3s; }
  .sim-bar { width: 100%; max-width: 52px; border-radius: 6px 6px 2px 2px; transition: height .35s, background .35s; }
  .sim-pill { display: inline-block; padding: 2px 8px; border-radius: 99px; font-size: 12px; font-weight: 700; }
  .sim-caption { margin-top: 10px; padding: 7px 12px; border-radius: 7px; font-size: 13px; font-weight: 600; background: rgba(37,99,235,0.08); color: #1e3a8a; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  html.dark .sim-caption { background: rgba(59,130,246,0.16); color: #e2e8f0; }
  #sec-faq .faq-stage { border-radius: 10px; padding: 10px 14px; background: rgba(148,163,184,0.08); border: 1px solid rgba(148,163,184,0.2); overflow: hidden; }
  html.dark #sec-faq .faq-card { background: #1e293b !important; border-color: #334155 !important; }
  html.dark #sec-faq .faq-title { color: #f8fafc !important; }
  html.dark #sec-faq .faq-one { color: #94a3b8 !important; }
  html.dark #sec-faq .faq-stage { background: rgba(15,23,42,0.72) !important; border-color: #334155 !important; }
  html.dark #sec-faq svg text.svg-ink { fill: #e2e8f0 !important; }
  html.dark #sec-faq svg text.svg-mut { fill: #94a3b8 !important; }

  /* KPI Cards */
  html.dark .kpi-label { color: #94a3b8; }
  html.dark .kpi-val { color: #f8fafc; }
  html.dark .kpi-val.blue { color: #60a5fa; }
  html.dark .kpi-val.green { color: #4ade80; }
  html.dark .kpi-val.orange { color: #fb923c; }

  /* Distribution Card (#sec-dist) */
  html.dark #sec-dist > div:first-child > div:first-child { color: #f1f5f9 !important; }

  /* Tables & Highlighted Primary Model Row */
  html.dark table { color: #e2e8f0; }
  html.dark th { background: #172033 !important; color: #cbd5e1 !important; border-color: #263348 !important; }
  html.dark td { border-color: #1f2937 !important; color: #e2e8f0; }
  html.dark tr.primary-row, html.dark tr.primary-row td, html.dark #sec-compare tr[style*="background"] td {
    background: rgba(37, 99, 235, 0.22) !important;
    color: #f8fafc !important;
  }
  html.dark tr.primary-row td b, html.dark tr.primary-row td strong { color: #ffffff !important; }

  /* Confusion Matrix (#sec-cm Left) */
  html.dark #sec-cm td[style*="#dcfce7"], html.dark #sec-cm td[style*="#f0fdf4"], html.dark .cm-ok, html.dark .cm-cell.diag {
    background: rgba(22, 163, 74, 0.22) !important;
    color: #86efac !important;
    border-color: #1f2937 !important;
  }
  html.dark #sec-cm td[style*="#dcfce7"] b, html.dark #sec-cm td[style*="#dcfce7"] strong { color: #4ade80 !important; }
  html.dark #sec-cm td[style*="#fee2e2"], html.dark #sec-cm td[style*="#fef2f2"], html.dark .cm-err, html.dark .cm-cell.off {
    background: rgba(220, 38, 38, 0.20) !important;
    color: #fca5a5 !important;
    border-color: #1f2937 !important;
  }
  html.dark #sec-cm td[style*="#fee2e2"] b, html.dark #sec-cm td[style*="#fee2e2"] strong { color: #f87171 !important; }
  html.dark #sec-cm td[style*="#f8fafc"], html.dark .cm-zero, html.dark .cm-cell.zero {
    background: #162033 !important;
    color: #64748b !important;
  }
  /* 3 Bottom Tier Summary Cards inside #sec-cm */
  html.dark #sec-cm div[style*="#f0fdf4"] { background: rgba(22, 163, 74, 0.14) !important; border-color: rgba(34, 197, 94, 0.35) !important; color: #dcfce7 !important; }
  html.dark #sec-cm div[style*="#f0fdf4"] div { color: #86efac !important; }
  html.dark #sec-cm div[style*="#fffbeb"], html.dark #sec-cm div[style*="#fefce8"] { background: rgba(217, 119, 6, 0.14) !important; border-color: rgba(245, 158, 11, 0.35) !important; color: #fef3c7 !important; }
  html.dark #sec-cm div[style*="#fffbeb"] div, html.dark #sec-cm div[style*="#fefce8"] div { color: #fcd34d !important; }
  html.dark #sec-cm div[style*="#fef2f2"] { background: rgba(220, 38, 38, 0.14) !important; border-color: rgba(239, 68, 68, 0.35) !important; color: #fee2e2 !important; }
  html.dark #sec-cm div[style*="#fef2f2"] div { color: #fca5a5 !important; }

  /* Feature Importance Top-8 (#sec-cm Right) */
  html.dark .feat-name { color: #e2e8f0 !important; }
  html.dark .feat-bar-wrap { background: #1e293b !important; }
  html.dark .feat-val { color: #60a5fa !important; }
  html.dark #sec-cm div[style*="border-top:1px dashed"] { border-top-color: #263348 !important; color: #94a3b8 !important; }

  /* Heatmap & Test Dog Cards */
  html.dark .heat-table th.st-col1, html.dark .heat-table th.st-col2, html.dark .heat-table th.st-col3 { background: #172033 !important; }
  html.dark .heat-table td.st-col1, html.dark .heat-table td.st-col2, html.dark .heat-table td.st-col3 { background: #111827 !important; }
  html.dark .dog-jump { color: #60a5fa; }
  html.dark .dog-jump:hover { color: #93c5fd; }
  html.dark .hcell.empty, html.dark .hcell-cmp.empty { background: #162033 !important; color: #475569 !important; border-color: #1f2937 !important; }
  html.dark .hcell-cmp { background: #162033; border-color: #293850; }
  html.dark .hcell-cmp.is-match { background: rgba(22, 163, 74, 0.18); border-color: #22c55e; }
  html.dark .hcell-cmp.is-miss { background: rgba(220, 38, 38, 0.24); border-color: #ef4444; }
  html.dark .hcmp-gt.ok { color: #4ade80; }
  html.dark .hcmp-gt.bad { color: #fca5a5; }
  html.dark .hcmp-gt.none { color: #94a3b8; }
  html.dark .td-card { background: #162033; border-color: #293850; color: #e2e8f0; }
  html.dark .td-card div { color: #cbd5e1; }
  html.dark .td-miss-chip { background: rgba(220, 38, 38, 0.22); color: #fca5a5; border-color: #ef4444; }
  html.dark .td-miss-chip:hover { background: rgba(220, 38, 38, 0.36); }

  /* Quick Term Chips, Jump Buttons, & Tags */
  html.dark .term-chip-bar { background: #111827; border-color: #1f2937; }
  html.dark .term-chip { background: #162033; border-color: #293850; color: #93c5fd; }
  html.dark .term-chip:hover { background: #172554; border-color: #3b82f6; color: #bfdbfe; }
  html.dark .term-pop:hover { color: #93c5fd; background: rgba(59, 130, 246, 0.18); }
  html.dark .term-q { background: #1e3a8a; color: #93c5fd; }
  html.dark .hjump-btn { background: #162033; border-color: #293850; color: #cbd5e1; }
  html.dark .hjump-btn:hover, html.dark .hjump-btn.primary { background: #172554; border-color: #3b82f6; color: #93c5fd; }
  html.dark .tag-blue { background: rgba(37, 99, 235, 0.22); color: #93c5fd; border-color: rgba(59, 130, 246, 0.35); }
  html.dark .tag-green { background: rgba(22, 163, 74, 0.22); color: #86efac; border-color: rgba(34, 197, 94, 0.35); }
  html.dark .tag-orange { background: rgba(234, 88, 12, 0.22); color: #fdba74; border-color: rgba(249, 115, 22, 0.35); }
  html.dark .tag-red { background: rgba(220, 38, 38, 0.22); color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
  html.dark .tag-gray { background: #1e293b; color: #cbd5e1; border-color: #334155; }

  /* Split Card, Diagrams, & Modals */
  html.dark #sec-split div[style*="background:#f8fafc"],
  html.dark #sec-split div[style*="background:#f0fdf4"],
  html.dark #sec-split div[style*="background:#fff7ed"] { background: #162033 !important; border-color: #293850 !important; color: #e2e8f0 !important; }
  html.dark #sec-split div[style*="color:#1e40af"] { color: #93c5fd !important; }
  html.dark #sec-split div[style*="color:#166534"] { color: #86efac !important; }
  html.dark .diag-card { background: #162033 !important; border-color: #293850 !important; }
  html.dark .diag-card .diag-head > span:first-child { color: #f1f5f9 !important; }
  html.dark .diag-card > div:last-child { color: #cbd5e1 !important; }
  html.dark .diag-card svg { background: #f8fafc; border-radius: 7px; padding: 4px; box-sizing: border-box; }
  html.dark .dmodal { background: #111827; border: 1px solid #334155; color: #e2e8f0; }
  html.dark .dmodal-head { background: #162033; border-bottom-color: #293850; }
  html.dark .dmodal-title { color: #f8fafc; }
  html.dark .dmodal-close { background: #1e293b; color: #cbd5e1; border-color: #334155; }
  html.dark .dmodal-tab, html.dark .dmodal-btn { background: #1e293b; color: #cbd5e1; border-color: #334155; }
  html.dark .dmodal-tab.active, html.dark .dmodal-btn.active { background: #2563eb; color: #fff; border-color: #3b82f6; }
  html.dark #dmodal-orig-stage, html.dark #dmodal-stage { background: #f8fafc; color: #0f172a; border-color: #334155; }
  html.dark #dmodal-orig-note, html.dark #dmodal-note { background: #162033; border-color: #293850; color: #cbd5e1; }
  html.dark .delta-pill.good { background: rgba(22, 163, 74, 0.22); color: #86efac; }
  html.dark .delta-pill.bad { background: rgba(220, 38, 38, 0.22); color: #fca5a5; }
  html.dark .delta-pill.flat { background: rgba(234, 179, 8, 0.22); color: #fde047; }
  html.dark .print-btn { background: #2563eb; color: #fff; border-color: #3b82f6; }
  html.dark .theme-btn { background: #1e293b; color: #fde68a; border-color: #475569; }
  html:not(.dark) .theme-btn { background: #f1f5f9; color: #1e293b; border-color: #cbd5e1; }

  @media print {
    html.dark body, body { background: #fff !important; color: #111827 !important; padding: 0; }
    .print-btn, .theme-btn, .toc, .dmodal-backdrop, .diag-zoom-hint { display: none !important; }
    .svg-pulse, .svg-dash, .svg-blink, .svg-scan, .svg-glow { animation: none !important; }
    .card { break-inside: avoid; }
  }
  /* Global comfortable large typography for high-res widescreen monitors */
  body { font-size: 15px !important; line-height: 1.65 !important; padding: 18px 20px !important; }
  .header h1 { font-size: 24px !important; }
  .meta-line { font-size: 13.5px !important; }
  h2 { font-size: 18.5px !important; }
  h3 { font-size: 16px !important; }
  .muted { font-size: 13.5px !important; }
  .tag { font-size: 12.5px !important; padding: 2px 9px !important; }
  #sec-summary > div:first-child { font-size: 16px !important; }
  #sec-summary > div:nth-child(2) > div { font-size: 14.5px !important; line-height: 1.65 !important; padding: 13px 16px !important; }
  #sec-dist > div:first-child > div:first-child { font-size: 15px !important; }
  #sec-dist > div:nth-child(2) { height: 28px !important; font-size: 13px !important; }
  .kpi-card { padding: 14px 16px !important; }
  .kpi-label { font-size: 13.5px !important; }
  .kpi-val { font-size: 30px !important; }
  .kpi-sub { font-size: 12.5px !important; }
  table { font-size: 14px !important; }
  table th { font-size: 13.5px !important; padding: 10px 12px !important; }
  table td { font-size: 14px !important; padding: 10px 12px !important; }
  .info-grid { font-size: 14px !important; }
  .toc { width: 256px !important; }
  .toc-title { font-size: 15.5px !important; }
  .toc a, .toc details.toc-grp > summary { font-size: 14px !important; padding: 8px 11px !important; }
  .toc a.sub { font-size: 13px !important; padding: 5px 8px 5px 12px !important; }
  .toc .toc-subhdr { font-size: 11.5px !important; }
  #sec-faq .faq-title { font-size: 16.5px !important; }
  #sec-faq .faq-one { font-size: 14.5px !important; }
  .sim-caption { font-size: 14px !important; padding: 9px 14px !important; }
  .sim-pill { font-size: 13px !important; padding: 3px 10px !important; }
  #sec-algo .diag-head > span:first-child { font-size: 16.5px !important; }
  #sec-algo .diag-card > div:last-child { font-size: 14.5px !important; }
  .fold-card > summary strong { font-size: 16.5px !important; }
</style>
</head>
<body>
<div class="layout">
  <nav class="toc" aria-label="报告目录">
    <div class="toc-head">
      <div class="toc-title">📑 报告目录</div>
      <button type="button" id="toc-toggle-all" class="toc-all-btn">展开子目</button>
    </div>
    <a href="#sec-summary" class="active">🎯 核心结论</a>
    ${cmHtml || featHtml ? `
    <details class="toc-grp">
      <summary data-jump="#sec-compare"><span><span class="toc-caret">▶</span> ${nCompare}、AI 模型 vs 传统规则</span><span class="toc-cnt">2</span></summary>
      <div class="toc-sublist">
        <a href="#sec-compare" class="sub">模型对比总览</a>
        <a href="#sec-cm" class="sub">混淆矩阵 &amp; 特征权重</a>
      </div>
    </details>` : `<a href="#sec-compare">${nCompare}、AI 模型 vs 传统规则</a>`}
    ${hasHeatSec ? `<a href="#sec-heat">${nHeat}、测试集 AI vs 兽医日历</a>` : ""}
    ${hasCareSec ? `<a href="#sec-care">${nCare}、护理 / 治疗前后变化</a>` : ""}
    <a href="#sec-split">${nSplit}、训练/测试切分概览</a>
    <details class="toc-grp">
      <summary data-jump="#sec-faq"><span><span class="toc-caret">▶</span> 💡 高频疑问解答 (FAQ)</span><span class="toc-cnt">6</span></summary>
      <div class="toc-sublist">
        <a href="#faq-q1" class="sub">Q1 进出 S2 与刷新时机</a>
        <a href="#faq-q2" class="sub">Q2 偏离到 S2 耗时</a>
        <a href="#faq-q3" class="sub">Q3 正常标准与防误报</a>
        <a href="#faq-q4" class="sub">Q4 打断睡眠次数统计</a>
        <a href="#faq-q5" class="sub">Q5 早起 2h 防误报</a>
        <a href="#faq-ask" class="sub">✍️ 提交新疑问</a>
      </div>
    </details>
    <details class="toc-grp">
      <summary data-jump="#sec-algo"><span><span class="toc-caret">▶</span> 📖 算法与评测附录</span><span class="toc-cnt">10</span></summary>
      <div class="toc-sublist">
        <a href="#algo-eval" class="sub toc-subhdr">🔬 评测与 4 项压测</a>
        <a href="#algo-vet" class="sub">兽医真值标准</a>
        <a href="#algo-disconnect" class="sub">蓝牙断联压测</a>
        <a href="#algo-noise" class="sub">上游抓挠噪声压测</a>
        <a href="#algo-jitter" class="sub">防单日抖动平滑</a>
        <a href="#algo-core" class="sub toc-subhdr">🧠 核心算法与指标（按因果顺序）</a>
        <a href="#algo-lifecycle" class="sub">1. 冷启动到双基线全流程</a>
        <a href="#algo-whistle" class="sub">2. 每日抓挠总秒数 (Whistle 4 档)</a>
        <a href="#algo-pop_base" class="sub">3. 尺子① 健康群体基线</a>
        <a href="#algo-self_base" class="sub">4. 尺子② 个人自身基线</a>
        <a href="#algo-ema3" class="sub">5. 3 天平滑抓挠频率</a>
        <a href="#algo-bridge" class="sub">6. 断联桥接连抓天数</a>
      </div>
    </details>
    <a href="#sec-dogs">🐾 狗档案明细</a>
    ${trainHeatDogs.length > 0 && hasHeatSec ? `<a href="#sec-train-heat">🏋️ 训练集日历</a>` : ""}
  </nav>
  <div class="wrap">
  <div class="header">
    <div>
      <h1>🐾 ${esc(title)}</h1>
      <div class="meta-line">
        <span>📅 生成时间：${esc(nowStr)}</span>
        <span>👤 报告人：${esc(reporter || "算法团队")}</span>
        <span>📦 测试数据源：${esc(sourceLabel)}</span>
        <span>🧪 测试集：${esc(testSet ? `${testSet.name}（${testSet.dog_imus.length}只狗锁定）` : `全部狗全量回放（${evalRes.n_dogs}只狗）`)}</span>
      </div>
    </div>
    <div class="hdr-actions">
      <button id="theme-toggle-btn" type="button" class="theme-btn">🌙 暗黑模式</button>
      <button class="print-btn" onclick="window.print()">🖨️ 打印 / 导出 PDF</button>
    </div>
  </div>

  ${execSummaryHtml}

  <div class="kpi-grid">
    <div class="kpi">
      <div class="kpi-label">Macro F1（三分类综合）</div>
      <div class="kpi-val blue">${pctStr(gt?.macro_f1)}</div>
      <div class="kpi-sub">S0 / S1 / S2 三档 F1 均值 · ${esc(gtLabel)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">S0 正常 F1</div>
      <div class="kpi-val green">${cmStats ? `${cmStats[0].f1.toFixed(1)}%` : "—"}</div>
      <div class="kpi-sub">${cmStats ? `误检 ${cmStats[0].fp} 天 · 漏检 ${cmStats[0].fn} 天` : "正常皮肤识别"}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">S1 轻度 F1</div>
      <div class="kpi-val orange">${cmStats ? `${cmStats[1].f1.toFixed(1)}%` : "—"}</div>
      <div class="kpi-sub">${cmStats ? `共 ${cmStats[1].total} 天 · 误检 ${cmStats[1].fp} · 漏检 ${cmStats[1].fn}` : "轻度样本较少"}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">S2 重度 F1</div>
      <div class="kpi-val green">${cmStats ? `${cmStats[2].f1.toFixed(1)}%` : "—"}</div>
      <div class="kpi-sub">${cmStats ? `误检 ${cmStats[2].fp} 天 · 漏检 ${cmStats[2].fn} 天` : "重度皮肤识别"}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Accuracy（整体准确率）</div>
      <div class="kpi-val blue">${pctStr(gt?.accuracy)}</div>
      <div class="kpi-sub">${cmStats ? `命中 ${cmStats[0].tp + cmStats[1].tp + cmStats[2].tp} / ${cmStats[0].total + cmStats[1].total + cmStats[2].total} 天` : esc(gtLabel)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label"><span class="term-pop" data-diag="disconnect" title="点击查看蓝牙断联压测图解">断连稳定性<i class="term-q">?</i></span> &amp; 规模</div>
      <div class="kpi-val">${primaryReport?.disconnect_consistency_pct !== null && primaryReport?.disconnect_consistency_pct !== undefined ? `${primaryReport.disconnect_consistency_pct.toFixed(1)}%` : "—"}</div>
      <div class="kpi-sub">${evalRes.n_dogs}狗 · ${evalRes.n_rows}天（丢包 ${evalRes.disconnect_drop_pct}%）</div>
    </div>
  </div>

  ${s1NoticeHtml}

  <div id="sec-compare" class="card">
    <h2>${nCompare}、AI 模型 vs 传统规则效果对比</h2>
    <table>
      <thead>
        <tr>
          <th>方案名称</th>
          <th>类型</th>
          <th>有效狗×天</th>
          <th>Macro F1</th>
          <th>Accuracy</th>
          <th>S0 正常 F1 (误/漏)</th>
          <th>S1 轻度 F1 (误/漏)</th>
          <th>S2 重度 F1 (误/漏)</th>
          <th><span class="term-pop" data-diag="jitter" title="点击查看 2 天防抖平滑图解">来回跳档率<i class="term-q">?</i></span></th>
          <th><span class="term-pop" data-diag="disconnect" title="点击查看蓝牙断联压测图解">断连稳定性<i class="term-q">?</i></span></th>
        </tr>
      </thead>
      <tbody>
        ${evalRes.reports
          .filter((r) => r.model_id === "pm_rule" || (primaryReport && r.model_id === primaryReport.model_id))
          .map((r) => {
            const isPrimary = primaryReport && r.model_id === primaryReport.model_id && r.model_id !== "pm_rule";
            const m = modelById.get(r.model_id);
            const met = r.gt_metrics || m?.cv_metrics || null;
            const metTag = r.gt_metrics ? "" : m?.cv_metrics ? ' <span class="muted">(CV)</span>' : "";
            const algoCn = r.algo === "rule" ? "传统规则" : "AI 模型";
            const cs = calcClassStats(met?.confusion_matrix);
            const fmtCls = (idx: number) =>
              cs ? `<b>${cs[idx].f1.toFixed(1)}%</b> <span class="muted">(误${cs[idx].fp}/漏${cs[idx].fn})</span>` : "—";
            return `<tr class="${isPrimary ? "primary-row" : ""}">
              <td><b>${esc(r.name)}</b>${isPrimary ? ' <span class="tag tag-blue">推荐主模型</span>' : ""}</td>
              <td><span class="tag ${r.algo === "rule" ? "tag-gray" : "tag-blue"}">${algoCn}</span></td>
              <td>${r.n_valid} / ${r.n_total}</td>
              <td><b>${pctStr(met?.macro_f1)}</b>${metTag}</td>
              <td><b>${pctStr(met?.accuracy)}</b></td>
              <td>${fmtCls(0)}</td>
              <td>${fmtCls(1)}</td>
              <td>${fmtCls(2)}</td>
              <td>${r.jitter_rate_pct.toFixed(1)}%</td>
              <td>${r.disconnect_consistency_pct !== null && r.disconnect_consistency_pct !== undefined ? `${r.disconnect_consistency_pct.toFixed(1)}%` : "—"}</td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>
  </div>

  ${cmHtml || featHtml ? `<div id="sec-cm" class="grid2">${cmHtml}${featHtml}</div>` : ""}

  ${
    heatDates.length > 0 && heatDogs.length > 0
      ? `
  <div id="sec-heat" class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px">
      <h2 style="margin:0">${nHeat}、测试集对比热力日历：AI 预测 vs <span class="term-pop" data-diag="vet" title="点击查看兽医看图真值评定方式">兽医看图评估<i class="term-q">?</i></span>（共 ${dogRoster.length} 只锁定测试狗）</h2>
      <span class="tag tag-blue" style="padding:3px 10px;font-size:11.5px">↔️ 左右拖拉看全部日期 · 👆 点击任意格子看当天皮肤实拍与兽医结论</span>
    </div>
    <div class="test-dog-cards">
      ${heatDogs
        .map((d) => {
          let evalDays = 0;
          let hitDays = 0;
          const misses: { dt: string; ai: string; gt: string; src: string }[] = [];
          for (const dt of heatDates) {
            const c = cellMap.get(`${d.dog}::${dt}`);
            if (!c) continue;
            const aiT = normEvalTier(c.ml_tier);
            const vetT = normEvalTier(c.vet_grade);
            const gtT = vetT || normEvalTier(c.human_tier);
            if (aiT && gtT) {
              evalDays += 1;
              if (aiT === gtT) hitDays += 1;
              else misses.push({ dt, ai: aiT, gt: gtT, src: vetT ? "医" : "真" });
            }
          }
          const acc = evalDays > 0 ? ((hitDays / evalDays) * 100).toFixed(1) : "—";
          const accColor = evalDays === 0 ? "#64748b" : hitDays === evalDays ? "#15803d" : hitDays / evalDays >= 0.85 ? "#1677ff" : "#dc2626";
          const jdt = dogJumpDate.get(d.dog) || heatDates[heatDates.length - 1];
          return `
      <div class="td-card">
        <div class="td-head">
          <div>
            <span class="dog-jump" data-jump-dt="${esc(jdt)}" style="font-weight:700;font-size:13px">${esc(d.dog)}</span>
            <span class="muted" style="font-size:11px;margin-left:5px">${esc(d.site)} · 入库 ${esc(d.intake)}</span>
          </div>
          <span style="font-weight:800;font-size:13px;color:${accColor}">${evalDays > 0 ? `${acc}% (${hitDays}/${evalDays})` : "暂无真值"}</span>
        </div>
        <div style="font-size:11px;color:#475569">
          ${
            evalDays === 0
              ? `<span class="muted">暂无可比对的兽医/人工评估天数</span>`
              : misses.length === 0
                ? `<span style="color:#15803d;font-weight:600">✅ 全部 ${evalDays} 天 AI 预测与兽医真值 100% 一致</span>`
                : `<div style="margin-bottom:2px">偏差 ${misses.length} 天（点击直看当天实拍证据）：</div>${misses
                    .map(
                      (m) =>
                        `<span class="td-miss-chip hcell-click" data-cdog="${esc(d.dog)}" data-cdate="${esc(m.dt)}">${esc(m.dt.slice(5))}: AI ${m.ai} ≠ ${m.src}${m.gt}</span>`,
                    )
                    .join("")}`
          }
        </div>
      </div>`;
        })
        .join("")}
    </div>
    <div class="heat-bar">
      <div class="legend" style="margin-bottom:0">
        <span><i class="lbox" style="background:#52c41a"></i>AI S0 正常</span>
        <span><i class="lbox" style="background:#fa8c16"></i>AI S1 轻度</span>
        <span><i class="lbox" style="background:#ff4d4f"></i>AI S2 重度</span>
        <span><i class="lbox" style="background:#f0fdf4;border:1px solid #86efac"></i>与兽医一致 ✓</span>
        <span><i class="lbox" style="background:#fef2f2;border:2px solid #ef4444"></i>AI ≠ 兽医 ✗</span>
        <span><i class="lbox" style="background:#d4b106"></i>不足(4~16h)</span>
        <span><i class="lbox" style="background:#06b6d4;border-radius:50%"></i>护理/治疗</span>
      </div>
      <div class="heat-jumps">
        <span class="muted" style="font-size:11px">📅 按月直达：</span>
        ${heatMonths.map((ym) => `<button type="button" class="hjump-btn" data-jump-ym="${esc(ym)}">${esc(ym.slice(5))}月</button>`).join("")}
        <button type="button" class="hjump-btn primary" data-jump-end="1">⏭ 最新日期</button>
      </div>
    </div>
    <div class="heat-wrap heat-sync">
      <table class="heat-table">
        <thead>
          <tr>
            <th class="st-col1">狗名</th>
            <th class="st-col2">场地</th>
            <th class="st-col3">入库</th>
            ${heatDates
              .map((dt, i) => {
                const showM = i === 0 || dt.slice(0, 7) !== heatDates[i - 1].slice(0, 7);
                return `<th data-hdt="${esc(dt)}" data-hym="${esc(dt.slice(0, 7))}">${showM ? `${dt.slice(5, 7)}/${dt.slice(8)}` : dt.slice(8)}</th>`;
              })
              .join("")}
          </tr>
        </thead>
        <tbody>
          ${heatDogs
            .map((d) => {
              const jdt = dogJumpDate.get(d.dog) || heatDates[heatDates.length - 1];
              return `<tr>
              <td class="st-col1 dog-col"><span class="dog-jump" data-jump-dt="${esc(jdt)}" title="点击滚动到 ${esc(d.dog)} 的最新采集日期 (${esc(jdt)})">${esc(d.dog)}</span></td>
              <td class="st-col2 meta-col" title="${esc(d.site)}">${esc(d.site)}</td>
              <td class="st-col3 meta-col">${esc(d.intake)}</td>
              ${heatDates
                .map((dt) => {
                  const c = cellMap.get(`${d.dog}::${dt}`);
                  const matchedEvs = careEvents.filter((ev) => ev.date === dt && careMatchesDog(ev, d.dog, d.site));
                  const hasCare = matchedEvs.length > 0;
                  const cm = hasCare ? (CARE_SHORT[matchedEvs[0].category] || CARE_SHORT.other) : null;
                  const careTip = hasCare ? ` | 护理:${matchedEvs.map((e) => e.title).join("/")}` : "";
                  const badge = hasCare && cm
                    ? `<span style="position:absolute;top:-7px;left:50%;transform:translateX(-50%);background:${cm.color};color:#fff;font-size:8px;font-weight:700;line-height:11px;padding:0 2px;border-radius:2px;white-space:nowrap;box-shadow:0 0 0 1px #fff">${cm.short}</span>`
                    : "";
                  const careStyle = hasCare && cm ? `box-shadow:0 0 0 1.5px ${cm.color};margin-top:6px;` : "";
                  if (!c) {
                    return `<td><div class="hcell-cmp empty hcell-click" data-cdog="${esc(d.dog)}" data-cdate="${esc(dt)}" style="${careStyle}" title="${esc(`${d.dog} ${dt}${careTip} · 无采集数据 · 点击查看当日照片与兽医结论`)}">—${badge}</div></td>`;
                  }
                  const bg = TIER_BG[c.ml_tier] || "#1677ff";
                  const aiShort = c.ml_tier === "数据不足" ? "不足" : c.ml_tier === "断联跳过" ? "跳过" : c.ml_tier;
                  const aiT = normEvalTier(c.ml_tier);
                  const vetT = normEvalTier(c.vet_grade);
                  const gtT = vetT || normEvalTier(c.human_tier);
                  const gtPrefix = vetT ? "医" : "真";
                  const isCompared = !!(aiT && gtT);
                  const isMatch = isCompared && aiT === gtT;
                  const isMiss = isCompared && aiT !== gtT;
                  const cls = isMiss ? "is-miss" : isMatch ? "is-match" : "";
                  const gtHtml = gtT
                    ? `<span class="hcmp-gt ${isMiss ? "bad" : isMatch ? "ok" : "none"}">${gtPrefix}${gtT}${isCompared ? (isMatch ? " ✓" : " ✗") : ""}</span>`
                    : `<span class="hcmp-gt none">待医评</span>`;
                  const gtTip = gtT ? ` | ${vetT ? "兽医评估" : "真值"}:${gtT}${isCompared ? (isMatch ? "(一致✓)" : "(偏差✗)") : ""}` : " | 暂无兽医评估";
                  const tip = `${d.dog} ${dt} | AI预测:${c.ml_tier}${gtTip} | 佩戴${c.wear_hours.toFixed(1)}h | 抓挠${c.event_count}次(${c.scratch_per_h.toFixed(2)}/h)${careTip} · 点击查看当日照片与兽医结论`;
                  return `<td><div class="hcell-cmp ${cls} hcell-click" data-cdog="${esc(d.dog)}" data-cdate="${esc(dt)}" style="${careStyle}" title="${esc(tip)}"><span class="hcmp-ai" style="background:${bg}">${esc(aiShort)}</span>${gtHtml}${badge}</div></td>`;
                })
                .join("")}
            </tr>`;
            })
            .join("")}
        </tbody>
      </table>
    </div>
  </div>`
      : ""
  }

  ${
    relevantCareEvents.length > 0
      ? `
  <div id="sec-care" class="card">
    <h2>${nCare}、护理 / 治疗干预记录与前后 3 天抓挠变化</h2>
    <table>
      <thead>
        <tr>
          <th style="width:95px">日期</th>
          <th style="width:105px">类型</th>
          <th style="width:125px">作用对象</th>
          <th>干预内容</th>
          <th>干预前3天 → 后3天抓挠频率变化</th>
        </tr>
      </thead>
      <tbody>${careRowsHtml}</tbody>
    </table>
  </div>`
      : ""
  }

  <div id="sec-split" class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
      <h2 style="margin:0">${nSplit}、训练集 / 测试集切分与评测配置</h2>
      <span class="tag ${isStrictNoLeak ? "tag-green" : "tag-orange"}" style="padding:2px 10px;font-size:11.5px">
        ${isStrictNoLeak ? "✅ 按狗严格隔离 · 0 泄漏" : "🔁 全量回放（含训练狗）"}
      </span>
    </div>
    <div style="display:grid;grid-template-columns:1fr auto 1fr;gap:10px;align-items:stretch;margin-bottom:12px">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px">
        <div style="font-size:12px;font-weight:700;color:#1e40af;margin-bottom:8px">🏋️ 训练集（${trainDogsList.length} 只狗 · 按首日皮肤评级分组）</div>
        <div>${renderGroupedDogs(trainDogsList)}</div>
      </div>
      <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:0 4px;font-size:11px;font-weight:700;color:${isStrictNoLeak ? "#16a34a" : "#ea580c"}">
        <div style="font-size:18px">${isStrictNoLeak ? "🔒" : "🔁"}</div>
        <div>${isStrictNoLeak ? "0 重叠" : "全量"}</div>
      </div>
      <div style="background:${isStrictNoLeak ? "#f0fdf4" : "#fff7ed"};border:1px solid ${isStrictNoLeak ? "#bbf7d0" : "#fed7aa"};border-radius:8px;padding:10px 12px">
        <div style="font-size:12px;font-weight:700;color:${isStrictNoLeak ? "#166534" : "#9a3412"};margin-bottom:8px">
          🧪 本次测试集（${testSet ? `${testDogsList.length} 只锁定狗` : `全部 ${dogRoster.length} 只狗`} · 按首日皮肤评级分组）
        </div>
        <div>${renderGroupedDogs(testSet ? testDogsList : dogRoster.map((d) => d.dog))}</div>
      </div>
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:6px;font-size:11.5px;margin-bottom:10px">
      <span class="tag tag-gray">🤖 主模型：${esc(primaryModel?.name || primaryReport?.name || "—")}</span>
      <span class="tag tag-gray">📦 数据源：${esc(sourceLabel)}</span>
      <span class="tag tag-gray">📅 日期：${esc(dateSpan)}</span>
    </div>

  </div>

  <details id="sec-faq" class="fold-card" open style="border-left:4px solid #2563eb;scroll-margin-top:18px">
    <summary>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="fold-arrow">▶</span>
        <strong style="font-size:16.5px;color:#0f172a">💡 高频疑问解答（一图看懂 · 互动演示）</strong>
        <span class="tag tag-blue">5 大高频问题 · 点步骤切换或播放动图</span>
      </div>
      <span class="muted" style="font-size:12px">点击收起 / 展开</span>
    </summary>
    <div class="fold-body">
      <div class="muted" style="font-size:13px;margin-bottom:12px">大白话结论 + 互动分步图 · 点任意步骤可切换，点「▶ 播放动图」自动演示 · 底部可随时提新问题</div>

    <div class="faq-grid">
      <!-- Q1 -->
      <div id="faq-q1" class="diag-card faq-card" data-diag="tier_shift">
        <div class="faq-title">
          <span>Q1：怎么变红(S2)、怎么恢复？什么时候刷新？</span>
          <span class="diag-zoom-hint">🔍 点击手动模拟</span>
        </div>
        <div class="faq-one"><b>一句话：</b>突发猛挠 1 到 2 天直接亮红灯(<b>S2</b>)；好转先降黄灯(S1)再回绿灯(S0)；<b>每晚 00:00 自动日结刷新</b>（按完整自然日评估）。</div>
        <div id="live-faq-q1" class="live-sim-box"></div>
      </div>

      <!-- Q2 -->
      <div id="faq-q2" class="diag-card faq-card" data-diag="deviation_to_s2">
        <div class="faq-title">
          <span>Q2：能算出「开始变异常 → 变红 S2」用了几天吗？</span>
          <span class="diag-zoom-hint">🔍 点击切换场景</span>
        </div>
        <div class="faq-one"><b>一句话：可以，直接输出天数！</b>急性过敏 0 到 1 天变红，慢性恶化 3 到 7 天变红，中途断联 ≤2 天不断链。</div>
        <div id="live-faq-q2" class="live-sim-box"></div>
      </div>

      <!-- Q3 -->
      <div id="faq-q3" class="diag-card faq-card" data-diag="high_base_dog">
        <div class="faq-title">
          <span>Q3：怎么定“正常标准”？天生爱挠的健康狗会误报吗？</span>
          <span class="diag-zoom-hint">🔍 点击对比体验</span>
        </div>
        <div class="faq-one"><b>一句话：第 1 天先用行业标准，戴满 7 天记住狗狗自己习惯</b>；白天爱挠但夜里睡得香，不会误报。</div>
        <svg viewBox="0 0 880 112" style="width:100%;max-width:1200px;height:auto;display:block;margin:2px auto 10px">
          <rect x="6" y="8" width="268" height="96" rx="10" fill="#f0fdf4" stroke="#86efac" stroke-width="1.5"/>
          <text x="140" y="29" text-anchor="middle" font-size="12" fill="#166534" font-weight="800">① 天生爱挠健康狗（如巴利 0.80 次/h）</text>
          <rect x="20" y="40" width="114" height="24" rx="5" fill="#dcfce7"/>
          <text x="77" y="56" text-anchor="middle" font-size="10" fill="#15803d" font-weight="700">🌙 夜间安静 (几乎0挠)</text>
          <rect x="142" y="40" width="118" height="24" rx="5" fill="#dbeafe"/>
          <text x="201" y="56" text-anchor="middle" font-size="10" fill="#1d4ed8" font-weight="700">☀️ 白天轻挠 (单次~3s)</text>
          <rect x="20" y="72" width="240" height="23" rx="5" fill="#ffffff" stroke="#86efac"/>
          <text x="140" y="87.5" text-anchor="middle" font-size="10.5" fill="#166534" font-weight="800">✅ 综合判 S0 正常（巴利实测 92% 判对）</text>

          <text x="294" y="61" text-anchor="middle" font-size="14" fill="#64748b" font-weight="800">VS</text>

          <rect x="314" y="8" width="268" height="96" rx="10" fill="#fef2f2" stroke="#fca5a5" stroke-width="1.5"/>
          <text x="448" y="29" text-anchor="middle" font-size="12" fill="#991b1b" font-weight="800">② 真皮肤病狗（如奥迪 2.24 次/h）</text>
          <rect x="328" y="40" width="118" height="24" rx="5" fill="#fee2e2"/>
          <text x="387" y="56" text-anchor="middle" font-size="10" fill="#b91c1c" font-weight="700">🌙 夜间/静息高频痒醒</text>
          <rect x="454" y="40" width="114" height="24" rx="5" fill="#fef3c7"/>
          <text x="511" y="56" text-anchor="middle" font-size="10" fill="#b45309" font-weight="700">🔥 猛挠 15s+ 成簇连抓</text>
          <rect x="328" y="72" width="240" height="23" rx="5" fill="#ffffff" stroke="#fca5a5"/>
          <text x="448" y="87.5" text-anchor="middle" font-size="10.5" fill="#dc2626" font-weight="800">🚨 稳稳判 S2 重度（重度 100% 检出）</text>

          <path d="M588 56 L614 56" stroke="#8b5cf6" stroke-width="2" stroke-dasharray="4,2"/>
          <polygon points="614,52 622,56 614,60" fill="#8b5cf6"/>

          <rect x="626" y="8" width="248" height="96" rx="10" fill="#f5f3ff" stroke="#c4b5fd" stroke-width="1.5"/>
          <text x="750" y="29" text-anchor="middle" font-size="12" fill="#5b21b6" font-weight="800">③ 极端爱挠特例：App 1 键校准</text>
          <rect x="642" y="40" width="216" height="24" rx="5" fill="#ffffff" stroke="#ddd6fe"/>
          <text x="750" y="56" text-anchor="middle" font-size="10.5" fill="#6d28d9" font-weight="700">👆 主人点「已查皮肤正常 / 换毛期」</text>
          <text x="750" y="80" text-anchor="middle" font-size="9.5" fill="#5b21b6">自动切为个人习惯为主，彻底杜绝反复误报</text>
          <text x="750" y="94" text-anchor="middle" font-size="9.5" fill="#64748b">仅在比它自己平时明显恶化时提醒</text>
        </svg>
        <div id="live-faq-q3" class="live-sim-box"></div>
      </div>

      <!-- Q4 -->
      <div id="faq-q4" class="diag-card faq-card" data-diag="sleep_interrupt">
        <div class="faq-title">
          <span>Q4：打断睡眠次数怎么算？算法会直接给这个数据吗？</span>
          <span class="diag-zoom-hint">🔍 点击看完整 24h</span>
        </div>
        <div class="faq-one"><b>一句话：会直接给次数！</b>只要<b>静睡满 10 分钟后突然痒醒抓挠</b>就计 +1 次（不怕主人熬夜，白天午睡也算）。</div>
        <div id="live-faq-q4" class="live-sim-box"></div>
      </div>

      <!-- Q5 -->
      <div id="faq-q5" class="diag-card faq-card" data-diag="wear_bias">
        <div class="faq-title">
          <span>Q5：只戴早上起床 2 小时（刚好集中挠），会不会被误判生病？</span>
          <span class="diag-zoom-hint">🔍 点击拖动时长</span>
        </div>
        <div class="faq-one"><b>一句话：不会！</b>佩戴不足 4 小时自动跳过（0 误报），戴满 16 小时自然摊平早起高峰。</div>
        <svg viewBox="0 0 880 112" style="width:100%;max-width:1200px;height:auto;display:block;margin:2px auto 10px">
          <rect x="6" y="8" width="332" height="96" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.5"/>
          <text x="172" y="28" text-anchor="middle" font-size="11.5" fill="#1e3a8a" font-weight="800">① 为什么同时看「次/h + 24h 总秒数」？</text>
          <rect x="18" y="40" width="142" height="52" rx="6" fill="#eff6ff" stroke="#93c5fd"/>
          <text x="89" y="58" text-anchor="middle" font-size="10.5" fill="#1d4ed8" font-weight="800">次/h（归一化频次）</text>
          <text x="89" y="74" text-anchor="middle" font-size="9" fill="#475569">抗切窗误差 · 适配非24h佩戴</text>
          <text x="172" y="70" text-anchor="middle" font-size="13" fill="#64748b" font-weight="800">+</text>
          <rect x="184" y="40" width="142" height="52" rx="6" fill="#fefce8" stroke="#fde047"/>
          <text x="255" y="58" text-anchor="middle" font-size="10.5" fill="#a16207" font-weight="800">每日总秒数 (Whistle)</text>
          <text x="255" y="74" text-anchor="middle" font-size="9" fill="#475569">区分“轻挠2s” vs “猛挠15s”</text>

          <path d="M342 56 L366 56" stroke="#f59e0b" stroke-width="2" stroke-dasharray="4,2"/>
          <polygon points="366,52 374,56 366,60" fill="#f59e0b"/>

          <rect x="378" y="8" width="496" height="96" rx="10" fill="#fffbeb" stroke="#fcd34d" stroke-width="1.5"/>
          <text x="626" y="28" text-anchor="middle" font-size="11.5" fill="#92400e" font-weight="800">② 如何防“只戴早起 2h 集中挠 → 拉高误报”？（4 道门限防护）</text>
          <rect x="390" y="40" width="110" height="52" rx="6" fill="#f1f5f9" stroke="#94a3b8" stroke-dasharray="3,2"/>
          <text x="445" y="57" text-anchor="middle" font-size="10" fill="#475569" font-weight="800">&lt; 4h 断联跳过</text>
          <text x="445" y="74" text-anchor="middle" font-size="9" fill="#64748b">只戴早起2h直接跳过</text>
          <text x="445" y="86" text-anchor="middle" font-size="9" fill="#16a34a" font-weight="700">0 误报</text>

          <rect x="508" y="40" width="110" height="52" rx="6" fill="#fef3c7" stroke="#f59e0b"/>
          <text x="563" y="57" text-anchor="middle" font-size="10" fill="#b45309" font-weight="800">4~16h 数据不足</text>
          <text x="563" y="74" text-anchor="middle" font-size="9" fill="#92400e">标黄提醒 + 降权</text>
          <text x="563" y="86" text-anchor="middle" font-size="9" fill="#92400e">不污染个人基线</text>

          <rect x="626" y="40" width="110" height="52" rx="6" fill="#dcfce7" stroke="#22c55e"/>
          <text x="681" y="57" text-anchor="middle" font-size="10" fill="#15803d" font-weight="800">≥ 16h 完整绿天</text>
          <text x="681" y="74" text-anchor="middle" font-size="9" fill="#166534">天然覆盖昼 + 夜</text>
          <text x="681" y="86" text-anchor="middle" font-size="9" fill="#166534">摊平早起高峰</text>

          <rect x="744" y="40" width="118" height="52" rx="6" fill="#e0f2fe" stroke="#0ea5e9"/>
          <text x="803" y="57" text-anchor="middle" font-size="10" fill="#0369a1" font-weight="800">夜间/静息最高权</text>
          <text x="803" y="74" text-anchor="middle" font-size="9" fill="#0369a1">深睡静息痒醒最重</text>
          <text x="803" y="86" text-anchor="middle" font-size="9" fill="#0369a1">早起轻挠不骗模型</text>
        </svg>
        <div id="live-faq-q5" class="live-sim-box"></div>
      </div>
    </div>

    <!-- Colleague Question Collector Box -->
    <div id="faq-ask" class="faq-box" style="background:#f8fafc;border:1px dashed #94a3b8;border-radius:10px;padding:12px 14px;scroll-margin-top:18px">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-bottom:8px">
        <strong style="font-size:13px;color:#0f172a">✍️ 还有其他疑问？写下来，我们继续做成动图解答</strong>
        <span id="faq-api-badge" class="tag tag-gray" style="font-size:11px">连接平台提问库…</span>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start">
        <input id="faq-asker" type="text" placeholder="你的名字（选填）" style="width:140px;padding:6px 9px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px"/>
        <input id="faq-input" type="text" placeholder="输入你想确认的问题，例如：药浴当天漏戴半天怎么算？多只狗打闹会误报吗？" style="flex:1;min-width:260px;padding:6px 10px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px"/>
        <button id="faq-submit-btn" type="button" style="padding:6px 14px;border:none;border-radius:6px;background:#2563eb;color:#fff;font-size:12px;font-weight:600;cursor:pointer">🚀 提交疑问</button>
        <button id="faq-copy-btn" type="button" style="padding:6px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#334155;font-size:12px;cursor:pointer">📋 复制问题</button>
      </div>
      <div id="faq-msg" style="font-size:11.5px;margin-top:6px;min-height:16px"></div>
      <div id="faq-list" style="margin-top:8px;display:flex;flex-direction:column;gap:6px"></div>
    </div>
    </div>
  </details>

  <details id="sec-algo" class="fold-card">
    <summary>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="fold-arrow">▶</span>
        <strong style="font-size:15px;color:#0f172a">📖 附录：核心算法原理 &amp; 评测压测方法图解（有疑问时点击展开）</strong>
        <span class="tag tag-blue">默认折叠 · 含双基线 / Whistle 4 档 / 防早起误报 / 断联与噪声压测 · 点击任意卡片可放大交互</span>
      </div>
      <span class="muted" style="font-size:11.5px">点击展开查看图解</span>
    </summary>
    <div class="fold-body">
      <div id="algo-eval" style="font-size:12.5px;font-weight:700;color:#1e3a8a;margin:0 0 8px;scroll-margin-top:18px">🔬 评测标准答案与 4 项压测方法（点击卡片可放大交互）</div>
          <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px">
      <!-- 0. 兽医看照片真值答案来源 -->
      <div id="algo-vet" class="diag-card" data-diag="vet">
        <div class="diag-head">
          <span style="font-size:12.5px;font-weight:700;color:#0f172a">🩺 评测标准答案来源（兽医真值）</span>
          <span style="display:flex;align-items:center;gap:6px">
            <span class="tag tag-green">兽医看实拍照片评定</span>
            <span class="diag-zoom-hint">🔍 放大交互</span>
          </span>
        </div>
        <svg viewBox="0 0 320 50" style="width:100%;height:50px;display:block;margin-bottom:5px">
          <rect x="6" y="10" width="84" height="28" rx="6" fill="#fef3c7" stroke="#f59e0b"/>
          <text x="48" y="28" text-anchor="middle" font-size="11" fill="#92400e" font-weight="700">皮肤实拍照片</text>
          <text x="101" y="28" text-anchor="middle" font-size="13" fill="#64748b">→</text>
          <rect x="112" y="10" width="96" height="28" rx="6" fill="#dcfce7" stroke="#22c55e" class="svg-glow"/>
          <text x="160" y="28" text-anchor="middle" font-size="11" fill="#166534" font-weight="700">兽医定 S0/1/2</text>
          <text x="220" y="28" text-anchor="middle" font-size="11" fill="#64748b" font-weight="700">vs</text>
          <rect x="232" y="10" width="82" height="28" rx="6" fill="#e0f2fe" stroke="#0284c7"/>
          <text x="273" y="28" text-anchor="middle" font-size="11" fill="#0369a1" font-weight="700">项圈盲测</text>
        </svg>
        <div style="font-size:11px;color:#475569;line-height:1.45">每只狗的标准答案由<b>兽医查看皮肤实拍照片</b>逐日评定（同日多图投票，缺拍日取 ±1 天邻近实拍）；模型只用项圈抓挠数据盲测，不看照片。</div>
      </div>

      <!-- 1. 断联压测图解 -->
      <div id="algo-disconnect" class="diag-card" data-diag="disconnect">
        <div class="diag-head">
          <span style="font-size:12.5px;font-weight:700;color:#0f172a">📡 蓝牙断联压测</span>
          <span style="display:flex;align-items:center;gap:6px">
            <span class="tag tag-blue">随机丢包 ${evalRes.disconnect_drop_pct}%</span>
            <span class="diag-zoom-hint">🔍 放大交互</span>
          </span>
        </div>
        <svg viewBox="0 0 320 50" style="width:100%;height:50px;display:block;margin-bottom:5px">
          <rect x="6" y="14" width="18" height="20" rx="3" fill="#3b82f6"/>
          <rect x="28" y="14" width="18" height="20" rx="3" fill="#3b82f6"/>
          <g class="svg-blink"><rect x="50" y="14" width="18" height="20" rx="3" fill="#fee2e2" stroke="#ef4444" stroke-dasharray="2,2"/><text x="59" y="28" text-anchor="middle" font-size="11" fill="#ef4444" font-weight="700">×</text></g>
          <rect x="72" y="14" width="18" height="20" rx="3" fill="#3b82f6"/>
          <rect x="94" y="14" width="18" height="20" rx="3" fill="#3b82f6"/>
          <g class="svg-blink"><rect x="116" y="14" width="18" height="20" rx="3" fill="#fee2e2" stroke="#ef4444" stroke-dasharray="2,2"/><text x="125" y="28" text-anchor="middle" font-size="11" fill="#ef4444" font-weight="700">×</text></g>
          <rect x="138" y="14" width="18" height="20" rx="3" fill="#3b82f6"/>
          <rect x="160" y="14" width="18" height="20" rx="3" fill="#3b82f6"/>
          <text x="193" y="28" text-anchor="middle" font-size="13" fill="#64748b">→</text>
          <rect x="208" y="10" width="106" height="28" rx="6" fill="#dcfce7" stroke="#22c55e"/>
          <text x="261" y="28" text-anchor="middle" font-size="11" fill="#166534" font-weight="700">结论一致 ${primaryReport?.disconnect_consistency_pct !== null && primaryReport?.disconnect_consistency_pct !== undefined ? `${primaryReport.disconnect_consistency_pct.toFixed(1)}%` : "稳健"}</text>
        </svg>
        <div style="font-size:11px;color:#475569;line-height:1.45">刻意丢掉 ${evalRes.disconnect_drop_pct}% 的佩戴时段，模拟蓝牙断连漏传，检验模型在数据残缺时判档是否依然稳定。</div>
      </div>

      <!-- 2. 抓挠噪声图解 -->
      <div id="algo-noise" class="diag-card" data-diag="noise">
        <div class="diag-head">
          <span style="font-size:12.5px;font-weight:700;color:#0f172a">🎛️ 上游抓挠噪声压测</span>
          <span style="display:flex;align-items:center;gap:6px">
            <span class="tag tag-orange">随机波动 ±${evalRes.upstream_noise_pct}%</span>
            <span class="diag-zoom-hint">🔍 放大交互</span>
          </span>
        </div>
        <svg viewBox="0 0 320 52" style="width:100%;height:52px;display:block;margin-bottom:5px">
          <text x="116" y="11" text-anchor="middle" font-size="9.5" fill="#b45309" font-weight="700">±${evalRes.upstream_noise_pct}% 误差带</text>
          <rect x="8" y="20" width="144" height="10" rx="5" fill="#e2e8f0"/>
          <rect x="8" y="20" width="108" height="10" rx="5" fill="#0ea5e9"/>
          <rect x="98" y="16" width="36" height="18" rx="3" fill="rgba(245,158,11,0.24)" stroke="#f59e0b" stroke-dasharray="2,2" class="svg-scan"/>
          <text x="80" y="48" text-anchor="middle" font-size="9.5" fill="#64748b">上游抓挠次数（含误报 / 漏报）</text>
          <text x="170" y="29" text-anchor="middle" font-size="13" fill="#64748b">→</text>
          <rect x="186" y="11" width="126" height="28" rx="6" fill="#eff6ff" stroke="#3b82f6"/>
          <text x="249" y="29" text-anchor="middle" font-size="11" fill="#1d4ed8" font-weight="700">抗上游误差不乱判</text>
        </svg>
        <div style="font-size:11px;color:#475569;line-height:1.45">模拟抓挠识别模型偶尔多报或漏报 ${evalRes.upstream_noise_pct}%，检验皮肤评级不会被轻微识别波动带偏。</div>
      </div>

      <!-- 3. 防单日抖动图解 -->
      <div id="algo-jitter" class="diag-card" data-diag="jitter">
        <div class="diag-head">
          <span style="font-size:12.5px;font-weight:700;color:#0f172a">🛡️ 防单日抖动平滑</span>
          <span style="display:flex;align-items:center;gap:6px">
            <span class="tag ${antiJitter ? "tag-green" : "tag-gray"}">${antiJitter ? "已开启 · 2天确认" : "未开启"}</span>
            <span class="diag-zoom-hint">🔍 放大交互</span>
          </span>
        </div>
        <svg viewBox="0 0 320 52" style="width:100%;height:52px;display:block;margin-bottom:5px">
          <circle cx="24" cy="34" r="9" fill="#22c55e"/><text x="24" y="38" text-anchor="middle" font-size="9.5" fill="#fff" font-weight="700">S0</text>
          <line x1="33" y1="31" x2="67" y2="17" stroke="#cbd5e1" stroke-width="1.5" stroke-dasharray="2,2"/>
          <g class="svg-pulse"><circle cx="76" cy="15" r="10" fill="#fee2e2" stroke="#ef4444" stroke-dasharray="2,2"/><text x="76" y="18.5" text-anchor="middle" font-size="8.5" fill="#dc2626" font-weight="700">偶发</text></g>
          <line x1="85" y1="17" x2="119" y2="31" stroke="#cbd5e1" stroke-width="1.5" stroke-dasharray="2,2"/>
          <circle cx="128" cy="34" r="9" fill="#22c55e"/><text x="128" y="38" text-anchor="middle" font-size="9.5" fill="#fff" font-weight="700">S0</text>
          <path d="M 33 35 Q 76 44 119 35" fill="none" stroke="#16a34a" stroke-width="2.2" stroke-dasharray="5,3" class="svg-dash"/>
          <text x="155" y="29" text-anchor="middle" font-size="13" fill="#64748b">→</text>
          <rect x="170" y="11" width="142" height="28" rx="6" fill="#f0fdf4" stroke="#22c55e"/>
          <text x="241" y="29" text-anchor="middle" font-size="11" fill="#166534" font-weight="700">滤掉误报 · 抖动 ${primaryReport ? `${primaryReport.jitter_rate_pct.toFixed(1)}%` : "极低"}</text>
        </svg>
        <div style="font-size:11px;color:#475569;line-height:1.45">单天偶发挠得多不立刻报警，需连续 2 天异常才切档，避免“今天报病、明天正常”反复打扰。</div>
      </div>
    </div>
      <div style="margin-top:16px;padding-top:14px;border-top:1px dashed #cbd5e1">
        <div style="font-size:12.5px;font-weight:700;color:#1e3a8a;margin:0 0 10px">🧠 核心算法与关键指标图解（点击卡片可放大交互体验）</div>
        ${algoGalleryHtml}
      </div>
    </div>
  </details>

  <details id="sec-dogs" class="fold-card">
    <summary>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="fold-arrow">▶</span>
        <strong style="font-size:15px;color:#111827">狗档案明细${trainRoster.length > 0 ? `（测试集 ${dogRoster.length} 只 + 训练集 ${trainRoster.length} 只全貌）` : `（共 ${dogRoster.length} 只狗）`}</strong>
        <span class="tag tag-blue">默认折叠 · 点击展开查看品种 / 体型 / 入库等级 / 预测分布</span>
      </div>
      <span class="muted" style="font-size:11.5px">共 ${dogRoster.length + trainRoster.length} 只狗</span>
    </summary>
    <div class="fold-body">
      ${trainRoster.length > 0 ? `<div style="font-size:12px;font-weight:700;color:#166534;margin:0 0 6px">🧪 锁定测试集（${dogRoster.length} 只狗 · 仅用于盲测考试）</div>` : ""}
      <table>
        <thead>
          <tr>
            <th>狗名</th>
            <th>品种</th>
            <th>体型</th>
            <th>场地</th>
            <th>入库皮肤等级</th>
            <th>有效天 / 总天</th>
            <th>S0 正常</th>
            <th>S1 轻度</th>
            <th>S2 重度</th>
            <th>均抓挠频率</th>
          </tr>
        </thead>
        <tbody>
          ${renderRosterRows(dogRoster)}
        </tbody>
      </table>
      ${
        trainRoster.length > 0
          ? `
      <div style="font-size:12px;font-weight:700;color:#1e40af;margin:14px 0 6px">🏋️ 训练集（${trainRoster.length} 只狗 · 用于模型学习，供查看数据全貌）</div>
      <table>
        <thead>
          <tr>
            <th>狗名</th>
            <th>品种</th>
            <th>体型</th>
            <th>场地</th>
            <th>入库皮肤等级</th>
            <th>有效天 / 总天</th>
            <th>S0 正常</th>
            <th>S1 轻度</th>
            <th>S2 重度</th>
            <th>均抓挠频率</th>
          </tr>
        </thead>
        <tbody>
          ${renderRosterRows(trainRoster)}
        </tbody>
      </table>`
          : ""
      }
    </div>
  </details>

  ${
    trainHeatDogs.length > 0 && heatDates.length > 0
      ? `
  <details id="sec-train-heat" class="fold-card">
    <summary>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="fold-arrow">▶</span>
        <strong style="font-size:15px;color:#1e3a8a">训练集热力日历（共 ${trainHeatDogs.length} 只训练狗 · 仅供数据复盘）</strong>
        <span class="tag tag-gray">默认折叠 · 需要复盘训练狗数据时点击展开</span>
      </div>
      <span class="muted" style="font-size:11.5px">${esc(heatDates[0])} ~ ${esc(heatDates[heatDates.length - 1])}</span>
    </summary>
    <div class="fold-body">
      <div class="heat-wrap heat-sync">
        <table class="heat-table">
          <thead>
            <tr>
              <th class="st-col1">狗名</th>
              <th class="st-col2">场地</th>
              <th class="st-col3">入库</th>
              ${heatDates
                .map((dt, i) => {
                  const showM = i === 0 || dt.slice(0, 7) !== heatDates[i - 1].slice(0, 7);
                  return `<th data-hdt="${esc(dt)}" data-hym="${esc(dt.slice(0, 7))}">${showM ? `${dt.slice(5, 7)}/${dt.slice(8)}` : dt.slice(8)}</th>`;
                })
                .join("")}
            </tr>
          </thead>
          <tbody>
            ${trainHeatDogs
              .map((d) => {
                const jdt = dogJumpDate.get(d.dog) || heatDates[heatDates.length - 1];
                return `<tr>
                <td class="st-col1 dog-col"><span class="dog-jump" data-jump-dt="${esc(jdt)}" title="点击滚动到 ${esc(d.dog)} 的最新采集日期 (${esc(jdt)})">${esc(d.dog)}</span></td>
                <td class="st-col2 meta-col" title="${esc(d.site)}">${esc(d.site)}</td>
                <td class="st-col3 meta-col">${esc(d.intake)}</td>
                ${heatDates
                  .map((dt) => {
                    const c = trainCellMap.get(`${d.dog}::${dt}`);
                    const matchedEvs = careEvents.filter((ev) => ev.date === dt && careMatchesDog(ev, d.dog, d.site));
                    const hasCare = matchedEvs.length > 0;
                    const cm = hasCare ? (CARE_SHORT[matchedEvs[0].category] || CARE_SHORT.other) : null;
                    const careTip = hasCare ? ` | 护理:${matchedEvs.map((e) => e.title).join("/")}` : "";
                    const badge = hasCare && cm
                      ? `<span style="position:absolute;top:-7px;left:50%;transform:translateX(-50%);background:${cm.color};color:#fff;font-size:8px;font-weight:700;line-height:11px;padding:0 2px;border-radius:2px;white-space:nowrap;box-shadow:0 0 0 1px #fff">${cm.short}</span>`
                      : "";
                    const careStyle = hasCare && cm ? `box-shadow:0 0 0 1.5px ${cm.color};margin-top:6px;` : "";
                    if (!c) return `<td><div class="hcell empty hcell-click" data-cdog="${esc(d.dog)}" data-cdate="${esc(dt)}" style="${careStyle}" title="${esc(`${d.dog} ${dt}${careTip} · 点击查看当日照片与兽医结论`)}">×${badge}</div></td>`;
                    const bg = TIER_BG[c.ml_tier] || "#1677ff";
                    const txt = c.ml_tier === "S0" ? "" : c.ml_tier === "S1" ? "1" : c.ml_tier === "S2" ? "2" : c.ml_tier === "数据不足" ? "?" : "-";
                    const tip = `${d.dog} ${dt} | ${c.ml_tier} | 佩戴${c.wear_hours.toFixed(1)}h | 抓挠${c.event_count}次(${c.scratch_per_h.toFixed(2)}/h)${careTip} · 点击查看当日照片与兽医结论`;
                    return `<td><div class="hcell hcell-click" data-cdog="${esc(d.dog)}" data-cdate="${esc(dt)}" style="background:${bg};${careStyle}" title="${esc(tip)}">${txt}${badge}</div></td>`;
                  })
                  .join("")}
              </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    </div>
  </details>`
      : ""
  }

  <div class="footer">由 Smart-Label 皮肤健康评估平台自动生成 · 只读分享报告</div>
  </div>
</div>

<!-- Interactive Diagram Lightbox Modal -->
<div id="diag-modal" class="dmodal-backdrop" role="dialog" aria-modal="true">
  <div class="dmodal">
    <div class="dmodal-head">
      <div id="dmodal-title" class="dmodal-title">图解放大与交互演示</div>
      <button id="dmodal-close" class="dmodal-close" title="关闭 (ESC)">&times;</button>
    </div>
    <div class="dmodal-body">
      <div class="dmodal-tabs">
        <button type="button" id="dtab-orig" class="dmodal-tab active">🖼 静态图放大（完整图解）</button>
        <button type="button" id="dtab-demo" class="dmodal-tab">🎛️ 动态互动演示（拖动 / 切换场景）</button>
      </div>
      <div id="dmodal-orig-wrap">
        <div class="dmodal-zoombar">
          <span>矢量缩放：</span>
          <button type="button" class="dmodal-btn active" data-ozoom="100">100% 铺满</button>
          <button type="button" class="dmodal-btn" data-ozoom="135">135% 特大</button>
          <button type="button" class="dmodal-btn" data-ozoom="170">170% 超大</button>
        </div>
        <div id="dmodal-orig-stage" class="dmodal-orig-scroll"></div>
        <div id="dmodal-orig-note" class="dmodal-note"></div>
      </div>
      <div id="dmodal-demo-wrap" style="display:none">
        <div id="dmodal-ctrl" class="dmodal-ctrl"></div>
        <div id="dmodal-stage" class="dmodal-stage"></div>
        <div id="dmodal-note" class="dmodal-note"></div>
      </div>
    </div>
  </div>
</div>

<script>
(function(){
  // 0. Dark/Light Theme Toggle (Default: Dark Mode)
  var themeBtn = document.getElementById('theme-toggle-btn');
  function applyTheme(mode){
    var isDark = mode === 'dark';
    document.documentElement.classList.toggle('dark', isDark);
    if (themeBtn) themeBtn.textContent = isDark ? '☀️ 浅色模式' : '🌙 暗黑模式';
  }
  try {
    var savedTheme = localStorage.getItem('skin_report_theme');
    applyTheme(savedTheme === 'dark' ? 'dark' : 'light');
  } catch(e) {
    applyTheme('light');
  }
  if (themeBtn) {
    themeBtn.addEventListener('click', function(){
      var next = document.documentElement.classList.contains('dark') ? 'light' : 'dark';
      applyTheme(next);
      try { localStorage.setItem('skin_report_theme', next); } catch(e) {}
    });
  }

  // 1. Sticky TOC highlight
  var links = Array.from(document.querySelectorAll('.toc a'));
  var secs = links.map(function(a){ return document.querySelector(a.getAttribute('href')); }).filter(Boolean);
  if ('IntersectionObserver' in window && secs.length) {
    var obs = new IntersectionObserver(function(entries){
      entries.forEach(function(e){
        if (e.isIntersecting) {
          var id = '#' + e.target.id;
          links.forEach(function(a){ a.classList.toggle('active', a.getAttribute('href') === id); });
        }
      });
    }, { rootMargin: '-15% 0px -70% 0px', threshold: 0 });
    secs.forEach(function(s){ obs.observe(s); });
  }

  // 2. Interactive Diagram Lightbox
  var modal = document.getElementById('diag-modal');
  var titleEl = document.getElementById('dmodal-title');
  var ctrlEl = document.getElementById('dmodal-ctrl');
  var stageEl = document.getElementById('dmodal-stage');
  var noteEl = document.getElementById('dmodal-note');
  var closeBtn = document.getElementById('dmodal-close');
  var DEFAULT_DROP = ${Number(evalRes.disconnect_drop_pct || 25)};
  var DEFAULT_NOISE = ${Number(evalRes.upstream_noise_pct || 15)};
  var DEFAULT_ANTI = ${antiJitter ? "true" : "false"};

  function closeModal(){ modal.classList.remove('open'); }
  closeBtn.onclick = closeModal;
  modal.onclick = function(e){ if (e.target === modal) closeModal(); };
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') closeModal(); });

  function makeBtnGroup(options, activeVal, onSelect){
    ctrlEl.innerHTML = '';
    options.forEach(function(opt){
      var b = document.createElement('button');
      b.className = 'dmodal-btn' + (opt.val === activeVal ? ' active' : '');
      b.textContent = opt.label;
      b.onclick = function(){
        Array.from(ctrlEl.querySelectorAll('.dmodal-btn')).forEach(function(x){ x.classList.remove('active'); });
        b.classList.add('active');
        onSelect(opt.val);
      };
      ctrlEl.appendChild(b);
    });
  }

  function makeSlider(label, min, max, step, initVal, unit, onChange){
    ctrlEl.innerHTML = '';
    var lbl = document.createElement('span');
    lbl.style.fontWeight = '700';
    lbl.textContent = label + '：';
    var inp = document.createElement('input');
    inp.type = 'range'; inp.min = min; inp.max = max; inp.step = step; inp.value = initVal;
    inp.style.flex = '1'; inp.style.minWidth = '160px'; inp.style.accentColor = '#1677ff';
    var valSpan = document.createElement('span');
    valSpan.style.fontWeight = '700'; valSpan.style.color = '#1677ff'; valSpan.style.minWidth = '72px';
    valSpan.textContent = initVal + unit;
    inp.oninput = function(){
      valSpan.textContent = inp.value + unit;
      onChange(parseFloat(inp.value));
    };
    ctrlEl.appendChild(lbl); ctrlEl.appendChild(inp); ctrlEl.appendChild(valSpan);
  }

  var DEMOS = {
    tier_shift: function(){
      titleEl.textContent = '🔄 算法换挡模拟：S0 ↔ S1 ↔ S2 及时性与防突兀对比';
      var SCENS = {
        acute: {
          name: '① 急性过敏突发（S0 → S2 直跳，及时救治）',
          desc: '前 5 天完全健康（~0.25 次/h），第 6 天起突发剧烈瘙痒与夜间高频抓挠（2.4+ 次/h）。模型第 6~7 天直接 S0→S2 预警，不因必须先过 S1 而延误。',
          raw:   [0.25, 0.22, 0.28, 0.24, 0.26, 2.45, 2.70, 2.55, 2.60, 2.50],
          night: [0.05, 0.04, 0.06, 0.05, 0.05, 1.90, 2.20, 2.05, 2.10, 2.00],
          tiers: ['S0','S0','S0','S0','S0','S2','S2','S2','S2','S2']
        },
        recover: {
          name: '② 药浴/用药好转（S2 → S1 → S0 阶梯回落）',
          desc: '前 3 天重度 S2（~2.2 次/h），第 4 天药浴+头孢起效逐渐下降。得益于 3 天平滑，第 5~6 天先平稳降为 S1，第 8 天持续稳定后再降回 S0，不突兀不回弹。',
          raw:   [2.30, 2.15, 2.20, 1.35, 0.95, 0.82, 0.55, 0.35, 0.30, 0.28],
          night: [1.80, 1.65, 1.70, 0.90, 0.55, 0.42, 0.22, 0.10, 0.08, 0.06],
          tiers: ['S2','S2','S2','S2','S1','S1','S1','S0','S0','S0']
        },
        gradual: {
          name: '③ 慢病渐进恶化（S0 → S1 → S2 逐级预警）',
          desc: '第 4 天起轻度抬头（~0.95 次/h），第 5 天及时报 S1 轻度提醒；第 8 天进一步加重到 1.9+ 次/h，迅速升档 S2。',
          raw:   [0.28, 0.30, 0.32, 0.92, 1.05, 1.10, 1.18, 1.95, 2.20, 2.35],
          night: [0.06, 0.08, 0.07, 0.45, 0.58, 0.62, 0.68, 1.40, 1.75, 1.90],
          tiers: ['S0','S0','S0','S0','S1','S1','S1','S2','S2','S2']
        },
        spike: {
          name: '④ 单日偶发抓挠（稳住 S0，杜绝突兀闪红）',
          desc: '平时 0.30 次/h，仅第 5 天白天偶发挠多（1.45 次/h，夜间仍安静 0.12），第 6 天恢复正常。单日硬阈值会突兀跳 S1/S2，本模型稳稳保持 S0 零误报。',
          raw:   [0.28, 0.32, 0.26, 0.30, 1.45, 0.31, 0.29, 0.33, 0.27, 0.30],
          night: [0.06, 0.08, 0.05, 0.07, 0.12, 0.06, 0.05, 0.07, 0.06, 0.05],
          tiers: ['S0','S0','S0','S0','S0','S0','S0','S0','S0','S0']
        }
      };
      var cur = 'recover';
      ctrlEl.innerHTML = '';
      var btns = {};
      Object.keys(SCENS).forEach(function(k){
        var b = document.createElement('button');
        b.className = 'demo-btn';
        b.textContent = SCENS[k].name;
        b.onclick = function(){ cur = k; render(); };
        ctrlEl.appendChild(b);
        btns[k] = b;
      });
      function tierClr(t){ return t==='S2'?'#ef4444':(t==='S1'?'#f59e0b':'#22c55e'); }
      function tierBg(t){ return t==='S2'?'#fee2e2':(t==='S1'?'#fef3c7':'#dcfce7'); }
      function render(){
        Object.keys(btns).forEach(function(k){ btns[k].classList.toggle('active', k===cur); });
        var sc = SCENS[cur];
        var W = 640, H = 220, padL = 44, padR = 20, padT = 22, padB = 52;
        var n = sc.raw.length;
        var xs = function(i){ return padL + i * (W - padL - padR) / (n - 1); };
        var ys = function(v){ return padT + (1 - Math.min(3.0, v) / 3.0) * (H - padT - padB); };
        var smooth = sc.raw.map(function(_, i){
          var a = sc.raw[Math.max(0, i-2)], b = sc.raw[Math.max(0, i-1)], c = sc.raw[i];
          return 0.2*a + 0.3*b + 0.5*c;
        });
        var rawPts = sc.raw.map(function(v,i){ return xs(i)+','+ys(v); }).join(' ');
        var smPts = smooth.map(function(v,i){ return xs(i)+','+ys(v); }).join(' ');
        var pills = sc.tiers.map(function(t, i){
          var x = xs(i);
          return '<g><rect x="'+(x-17)+'" y="'+(H-34)+'" width="34" height="19" rx="5" fill="'+tierBg(t)+'" stroke="'+tierClr(t)+'"/><text x="'+x+'" y="'+(H-21)+'" text-anchor="middle" font-size="10" font-weight="700" fill="'+tierClr(t)+'">'+t+'</text><text x="'+x+'" y="'+(H-40)+'" text-anchor="middle" font-size="9.5" fill="#64748b">D'+(i+1)+'</text></g>';
        }).join('');
        var dots = smooth.map(function(v, i){
          return '<circle cx="'+xs(i)+'" cy="'+ys(v)+'" r="4.5" fill="'+tierClr(sc.tiers[i])+'" stroke="#fff" stroke-width="1.5"/>';
        }).join('');
        stageEl.innerHTML =
          '<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;max-width:680px;height:auto;display:block;margin:0 auto">'
          + '<line x1="'+padL+'" y1="'+ys(1.5)+'" x2="'+(W-padR)+'" y2="'+ys(1.5)+'" stroke="#fca5a5" stroke-dasharray="4,3"/>'
          + '<text x="'+(padL+4)+'" y="'+(ys(1.5)-4)+'" font-size="9" fill="#dc2626">重度参考带 (~1.5次/h)</text>'
          + '<line x1="'+padL+'" y1="'+ys(0.65)+'" x2="'+(W-padR)+'" y2="'+ys(0.65)+'" stroke="#fcd34d" stroke-dasharray="4,3"/>'
          + '<text x="'+(padL+4)+'" y="'+(ys(0.65)-4)+'" font-size="9" fill="#b45309">轻度参考带 (~0.65次/h)</text>'
          + '<polyline fill="none" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="3,3" points="'+rawPts+'"/>'
          + '<polyline fill="none" stroke="#2563eb" stroke-width="2.5" points="'+smPts+'"/>'
          + dots + pills
          + '</svg>';
        noteEl.innerHTML = '<b>场景解读：</b>' + sc.desc + ' <span style="color:#64748b">（灰虚线 = 单日原始频次，蓝实线 = 3 天加权平滑趋势，底部色块 = 当日算法输出档位）</span>';
      }
      render();
    },
    deviation_to_s2: function(){
      titleEl.textContent = '⏱ 偏离基线 → 进入 S2 爬坡时长 & 每日 00:00 刷新交互模拟';
      var scenarios = {
        acute: {
          label: '⚡ 急性过敏突发（1 天进 S2）',
          base: 0.35,
          days: [
            { d:'D1', r:0.32, t:'S0', dev:false },
            { d:'D2', r:0.38, t:'S0', dev:false },
            { d:'D3', r:1.95, t:'S2', dev:true },
            { d:'D4', r:2.30, t:'S2', dev:true },
            { d:'D5', r:2.10, t:'S2', dev:true },
            { d:'D6', r:1.85, t:'S2', dev:true }
          ],
          firstDev: 'D3', firstS2: 'D3', rampDays: 0,
          desc: 'D3 当天抓挠率突增至基线的 5.6 倍（且伴随夜间打断），00:00 日结直接触发首次偏离并一步进入 S2（爬坡耗时 0~1 天）。'
        },
        chronic: {
          label: '📈 慢性皮肤病渐进（5 天进 S2）',
          base: 0.35,
          days: [
            { d:'D1', r:0.34, t:'S0', dev:false },
            { d:'D2', r:0.62, t:'S1', dev:true },
            { d:'D3', r:0.78, t:'S1', dev:true },
            { d:'D4', r:0.95, t:'S1', dev:true },
            { d:'D5', r:1.18, t:'S1', dev:true },
            { d:'D6', r:1.68, t:'S2', dev:true }
          ],
          firstDev: 'D2', firstS2: 'D6', rampDays: 4,
          desc: 'D2 首次超过基线 1.6 倍（0.62/0.35=1.77x）记为偏离起点，随后每日 00:00 刷新连续爬坡，到 D6 正式进入 S2，算法直接输出「偏离→S2 耗时 = 4 天（连抓 5 天）」。'
        },
        bridge: {
          label: '🔗 中途断联 2 天桥接不断链',
          base: 0.35,
          days: [
            { d:'D1', r:0.30, t:'S0', dev:false },
            { d:'D2', r:0.72, t:'S1', dev:true },
            { d:'D3', r:null, t:'断联', dev:true },
            { d:'D4', r:null, t:'断联', dev:true },
            { d:'D5', r:1.15, t:'S1', dev:true },
            { d:'D6', r:1.75, t:'S2', dev:true }
          ],
          firstDev: 'D2', firstS2: 'D6', rampDays: 4,
          desc: 'D3~D4 项圈充电/断联 2 天，系统自动桥接 streak 不断链；D5 戴回继续恶化、D6 进入 S2，完整保留 D2→D6 爬坡周期记录。'
        }
      };
      var cur = 'chronic';
      ctrlEl.innerHTML = Object.keys(scenarios).map(function(k){
        return '<button class="demo-btn" data-k="'+k+'" style="padding:5px 11px;border-radius:6px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-size:12px">'+scenarios[k].label+'</button>';
      }).join(' ');
      ctrlEl.querySelectorAll('button[data-k]').forEach(function(b){
        b.onclick = function(){ cur = b.getAttribute('data-k'); render(); };
      });
      function render(){
        ctrlEl.querySelectorAll('button[data-k]').forEach(function(b){
          var on = b.getAttribute('data-k') === cur;
          b.style.background = on ? '#2563eb' : '#fff';
          b.style.color = on ? '#fff' : '#334155';
          b.style.borderColor = on ? '#2563eb' : '#cbd5e1';
        });
        var sc = scenarios[cur];
        var W = 680, H = 200, padL = 46, padR = 24, padT = 26, padB = 48;
        var xs = function(i){ return padL + i * (W - padL - padR) / (sc.days.length - 1); };
        var ys = function(v){ return H - padB - (Math.min(v, 2.5) / 2.5) * (H - padT - padB); };
        var devLineY = ys(sc.base * 1.6);
        var pts = sc.days.filter(function(x){ return x.r != null; }).map(function(x){
          var idx = sc.days.indexOf(x);
          return xs(idx)+','+ys(x.r);
        }).join(' ');
        var nodes = sc.days.map(function(x, i){
          var cx = xs(i);
          var isDevStart = x.d === sc.firstDev;
          var isS2Start = x.d === sc.firstS2;
          var clr = x.t === 'S2' ? '#dc2626' : x.t === 'S1' ? '#d97706' : x.t === 'S0' ? '#16a34a' : '#94a3b8';
          var bg = x.t === 'S2' ? '#fee2e2' : x.t === 'S1' ? '#fef3c7' : x.t === 'S0' ? '#dcfce7' : '#f1f5f9';
          var topTag = isS2Start ? '<text x="'+cx+'" y="'+(padT-8)+'" text-anchor="middle" font-size="9.5" fill="#dc2626" font-weight="700">🚨 进入 S2</text>'
            : isDevStart ? '<text x="'+cx+'" y="'+(padT-8)+'" text-anchor="middle" font-size="9.5" fill="#d97706" font-weight="700">⚡ 首次偏离</text>' : '';
          var dot = x.r != null
            ? '<circle cx="'+cx+'" cy="'+ys(x.r)+'" r="5.5" fill="'+clr+'" stroke="#fff" stroke-width="1.5"/><text x="'+cx+'" y="'+(ys(x.r)-9)+'" text-anchor="middle" font-size="9" fill="#334155">'+x.r.toFixed(2)+'</text>'
            : '<rect x="'+(cx-18)+'" y="'+(ys(0.9)-10)+'" width="36" height="20" rx="4" fill="#f1f5f9" stroke="#94a3b8" stroke-dasharray="3,2"/><text x="'+cx+'" y="'+(ys(0.9)+3)+'" text-anchor="middle" font-size="9" fill="#64748b">断联</text>';
          return '<g>'+topTag+dot
            + '<line x1="'+cx+'" y1="'+(H-padB)+'" x2="'+cx+'" y2="'+(H-padB+5)+'" stroke="#cbd5e1"/>'
            + '<rect x="'+(cx-19)+'" y="'+(H-34)+'" width="38" height="19" rx="5" fill="'+bg+'" stroke="'+clr+'"/>'
            + '<text x="'+cx+'" y="'+(H-21)+'" text-anchor="middle" font-size="9.5" font-weight="700" fill="'+clr+'">'+x.t+'</text>'
            + '<text x="'+cx+'" y="'+(H-39)+'" text-anchor="middle" font-size="9" fill="#64748b">'+x.d+' 00:00</text></g>';
        }).join('');
        stageEl.innerHTML =
          '<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;max-width:680px;height:auto;display:block;margin:0 auto">'
          + '<line x1="'+padL+'" y1="'+devLineY+'" x2="'+(W-padR)+'" y2="'+devLineY+'" stroke="#f59e0b" stroke-dasharray="4,3"/>'
          + '<text x="'+(padL+4)+'" y="'+(devLineY-4)+'" font-size="9" fill="#b45309">偏离基线触发线（1.6×基线 = '+(sc.base*1.6).toFixed(2)+' 次/h）</text>'
          + '<polyline fill="none" stroke="#2563eb" stroke-width="2.5" points="'+pts+'"/>'
          + nodes + '</svg>';
        noteEl.innerHTML = '<b>输出指标：</b>首次偏离日 = <b>'+sc.firstDev+'</b> ｜ 首次进入 S2 = <b>'+sc.firstS2+'</b> ｜ <b>爬坡耗时 = '+sc.rampDays+' 天</b><br/>' + sc.desc;
      }
      render();
    },
    sleep_interrupt: function(){
      titleEl.textContent = '🌙 抓挠打断睡眠（静息态打断 ≥10 分钟）24h 动态时间轴演示';
      var scenarios = {
        night_owl: {
          label: '🦉 主人熬夜到 01:00（健康狗）',
          events: [
            { h: 0.5, restMin: 3, kind: 'active', label: '00:30 陪主人看剧后挠 (前3min在动)' },
            { h: 8.2, restMin: 2, kind: 'active', label: '08:12 早起伸懒腰后挠 (前2min在动)' },
            { h: 19.5, restMin: 1, kind: 'active', label: '19:30 遛狗回来挠 (前1min在动)' }
          ],
          desc: '尽管 00:30 发生在半夜，但前 3 分钟狗狗正跟着熬夜的主人走动，不满足「静息 ≥10 分钟」，因此不误计为打断睡眠！最终 rest_interrupted_count = 0 次。'
        },
        sick_night: {
          label: '🚨 皮肤病狗夜间频醒（5 次打断）',
          events: [
            { h: 1.2, restMin: 48, kind: 'sleep', label: '01:12 静睡48min后抓挠 (+1)' },
            { h: 2.6, restMin: 35, kind: 'sleep', label: '02:36 静睡35min后抓挠 (+1)' },
            { h: 4.1, restMin: 52, kind: 'sleep', label: '04:06 静睡52min后抓挠 (+1)' },
            { h: 5.3, restMin: 28, kind: 'sleep', label: '05:18 静睡28min后抓挠 (+1)' },
            { h: 14.5, restMin: 25, kind: 'sleep', label: '14:30 午睡25min后抓挠 (+1)' },
            { h: 18.0, restMin: 2, kind: 'active', label: '18:00 玩耍中抓挠 (+0)' }
          ],
          desc: '夜间深睡被痒醒 4 次 + 下午午睡被痒醒 1 次，每次抓挠前均连续静息 ≥10 分钟，算法直接输出 rest_interrupted_count = 5 次，强力推动 S2 预警！'
        },
        nap: {
          label: '☀️ 白天午睡被痒醒（2 次打断）',
          events: [
            { h: 10.0, restMin: 4, kind: 'active', label: '10:00 活动中轻挠 (+0)' },
            { h: 13.4, restMin: 40, kind: 'sleep', label: '13:24 午睡40min后抓挠 (+1)' },
            { h: 15.8, restMin: 22, kind: 'sleep', label: '15:48 午睡22min后抓挠 (+1)' },
            { h: 20.5, restMin: 1, kind: 'active', label: '20:30 晚饭后活动抓挠 (+0)' }
          ],
          desc: '传统“仅看 22:00~06:00”会漏掉白天午睡被痒醒；静息态 ≥10 分钟口径精准捕获 2 次午睡打断，直接输出 rest_interrupted_count = 2 次。'
        }
      };
      var cur = 'sick_night';
      ctrlEl.innerHTML = Object.keys(scenarios).map(function(k){
        return '<button class="demo-btn" data-k="'+k+'" style="padding:5px 11px;border-radius:6px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-size:12px">'+scenarios[k].label+'</button>';
      }).join(' ');
      ctrlEl.querySelectorAll('button[data-k]').forEach(function(b){
        b.onclick = function(){ cur = b.getAttribute('data-k'); render(); };
      });
      function render(){
        ctrlEl.querySelectorAll('button[data-k]').forEach(function(b){
          var on = b.getAttribute('data-k') === cur;
          b.style.background = on ? '#7c3aed' : '#fff';
          b.style.color = on ? '#fff' : '#334155';
          b.style.borderColor = on ? '#7c3aed' : '#cbd5e1';
        });
        var sc = scenarios[cur];
        var hitCnt = sc.events.filter(function(e){ return e.kind === 'sleep'; }).length;
        var W = 680, H = 140, padL = 32, padR = 24, barY = 58, barH = 26;
        var hx = function(h){ return padL + (h / 24) * (W - padL - padR); };
        var ticks = [0, 3, 6, 9, 12, 15, 18, 21, 24].map(function(h){
          var x = hx(h);
          return '<line x1="'+x+'" y1="'+(barY+barH)+'" x2="'+x+'" y2="'+(barY+barH+5)+'" stroke="#94a3b8"/>'
            + '<text x="'+x+'" y="'+(barY+barH+18)+'" text-anchor="middle" font-size="9.5" fill="#64748b">'+(h<10?'0'+h:h)+':00</text>';
        }).join('');
        var markers = sc.events.map(function(e){
          var x = hx(e.h);
          var isSleep = e.kind === 'sleep';
          var clr = isSleep ? '#dc2626' : '#64748b';
          var restW = Math.min(28, Math.max(6, e.restMin * 0.55));
          return (isSleep ? '<rect x="'+(x-restW)+'" y="'+barY+'" width="'+restW+'" height="'+barH+'" fill="#ddd6fe"/>' : '')
            + '<line x1="'+x+'" y1="'+(barY-16)+'" x2="'+x+'" y2="'+(barY+barH)+'" stroke="'+clr+'" stroke-width="2"/>'
            + '<circle cx="'+x+'" cy="'+(barY-16)+'" r="5" fill="'+clr+'" stroke="#fff" stroke-width="1.5"/>'
            + '<text x="'+x+'" y="'+(barY-25)+'" text-anchor="middle" font-size="9.5" font-weight="700" fill="'+clr+'">'+(isSleep ? '+1' : '+0')+'</text>';
        }).join('');
        var listHtml = sc.events.map(function(e){
          var isSleep = e.kind === 'sleep';
          return '<span style="display:inline-block;margin:2px 4px 2px 0;padding:2px 7px;border-radius:4px;font-size:11px;background:'+(isSleep?'#fee2e2;color:#b91c1c;border:1px solid #fca5a5':'#f1f5f9;color:#475569;border:1px solid #cbd5e1')+'">'+e.label+'</span>';
        }).join('');
        stageEl.innerHTML =
          '<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;max-width:680px;height:auto;display:block;margin:0 auto">'
          + '<rect x="'+padL+'" y="'+barY+'" width="'+(W-padL-padR)+'" height="'+barH+'" rx="5" fill="#f1f5f9" stroke="#cbd5e1"/>'
          + '<rect x="'+padL+'" y="'+barY+'" width="'+(hx(6)-padL)+'" height="'+barH+'" rx="5" fill="#e0e7ff" opacity="0.65"/>'
          + '<rect x="'+hx(22)+'" y="'+barY+'" width="'+(hx(24)-hx(22))+'" height="'+barH+'" rx="5" fill="#e0e7ff" opacity="0.65"/>'
          + ticks + markers
          + '<text x="'+padL+'" y="128" font-size="9.5" fill="#64748b">紫色条 = 抓挠前连续静息 ≥10min ｜ 红点 (+1) = 计入打断睡眠 ｜ 灰点 (+0) = 清醒活动抓挠不计入</text>'
          + '</svg>'
          + '<div style="margin-top:8px;text-align:center">'+listHtml+'</div>';
        noteEl.innerHTML = '<b>算法直接输出：</b><code style="background:#ede9fe;color:#5b21b6;padding:2px 6px;border-radius:4px;font-weight:700">rest_interrupted_count = ' + hitCnt + ' 次/天</code><br/>' + sc.desc;
      }
      render();
    },
    lifecycle: function(){
      titleEl.textContent = '🔄 从第 0 天到第 12 天：S0 / S1 / S2 是怎么一步步算出来的？';
      var POP = 0.65;
      var SCEN = {
        adapt: {
          name: '健康新狗（前2天不适应项圈猛挠）',
          rates: [1.45, 1.25, 0.42, 0.38, 0.45, 0.40, 0.44, 0.39, 0.46, 0.41, 0.43, 0.40]
        },
        sick_s1: {
          name: '一戴上就已轻度生病（持续S1偏高）',
          rates: [1.12, 1.18, 1.08, 1.22, 1.15, 1.10, 1.20, 1.14, 1.25, 1.16, 1.19, 1.13]
        },
        sick: {
          name: '一戴上就已重度生病（持续S2高抓）',
          rates: [2.20, 2.35, 2.10, 2.40, 2.15, 2.25, 2.30, 2.18, 2.42, 2.22, 2.35, 2.28]
        },
        onset: {
          name: '平时安静，第 8 天起突然恶化',
          rates: [0.32, 0.30, 0.35, 0.31, 0.34, 0.29, 0.33, 1.25, 1.55, 1.95, 2.15, 2.20]
        },
        border: {
          name: '刚戴卡在S0/S1边界，第5天起持续S1轻度',
          rates: [0.78, 0.58, 0.82, 0.62, 0.98, 1.05, 1.02, 0.96, 1.08, 0.99, 1.04, 1.00]
        }
      };
      var curScen = 'adapt';
      var curDay = 5;

      function median(arr){
        var s = arr.slice().sort(function(a,b){ return a-b; });
        var m = Math.floor(s.length/2);
        return s.length % 2 ? s[m] : (s[m-1]+s[m])/2;
      }

      ctrlEl.innerHTML = '';
      var row1 = document.createElement('div');
      row1.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;width:100%;margin-bottom:6px';
      var scenBtns = [
        { k: 'adapt',   t: '🐶 健康新狗（前2天不适应项圈）' },
        { k: 'sick_s1', t: '🟠 一戴上就轻度生病 (S1)' },
        { k: 'sick',    t: '🔴 一戴上就重度生病 (S2)' },
        { k: 'onset',   t: '🚨 平时安静·第8天突然恶化' },
        { k: 'border',  t: '⚖️ 卡在S0/S1边界 · 持续轻度' }
      ];
      scenBtns.forEach(function(item){
        var b = document.createElement('button');
        b.className = 'dmodal-btn' + (item.k === curScen ? ' active' : '');
        b.textContent = item.t;
        b.onclick = function(){
          curScen = item.k;
          Array.from(row1.querySelectorAll('.dmodal-btn')).forEach(function(x){ x.classList.remove('active'); });
          b.classList.add('active');
          render();
        };
        row1.appendChild(b);
      });
      var row2 = document.createElement('div');
      row2.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%';
      var lbl = document.createElement('span'); lbl.style.fontWeight = '700'; lbl.textContent = '已攒完整佩戴天数：';
      var rng = document.createElement('input'); rng.type = 'range'; rng.min = 0; rng.max = 12; rng.step = 1; rng.value = curDay;
      rng.style.cssText = 'flex:1;min-width:160px;accent-color:#1677ff';
      var dVal = document.createElement('span'); dVal.style.cssText = 'font-weight:700;color:#1677ff;min-width:68px';
      rng.oninput = function(){ curDay = parseInt(rng.value, 10); render(); };
      row2.appendChild(lbl); row2.appendChild(rng); row2.appendChild(dVal);
      ctrlEl.appendChild(row1); ctrlEl.appendChild(row2);

      function render(){
        dVal.textContent = '第 ' + curDay + ' 天';
        var rates = SCEN[curScen].rates;
        var todayRate = curDay === 0 ? rates[0] : rates[curDay - 1];
        var hist = curDay === 0 ? [] : rates.slice(0, curDay);
        var trimmed = false;
        if (hist.length >= 5) {
          var first2 = median(hist.slice(0, 2));
          var rest = median(hist.slice(2));
          if (rest > 0 && first2 > rest * 1.5) {
            hist = hist.slice(2);
            trimmed = true;
          }
        }
        var popW, selfW, stageTxt, selfBase, stageCol;
        if (curDay === 0) {
          popW = 100; selfW = 0; selfBase = POP;
          stageTxt = '阶段① 第0天冷启动：100% 用健康群体基线 (0.65次/h · 对齐Whistle)';
          stageCol = '#0891b2';
        } else if (curDay <= 6) {
          var nEff = hist.length;
          popW = Math.round((2 / (nEff + 2)) * 100);
          selfW = 100 - popW;
          var med = median(hist);
          selfBase = (nEff * med + 2 * POP) / (nEff + 2);
          stageTxt = '阶段② 第1~6天贝叶斯平滑融合：群体 ' + popW + '% + 个人 ' + selfW + '%';
          stageCol = '#2563eb';
        } else {
          popW = 0; selfW = 100;
          selfBase = median(hist);
          stageTxt = '阶段③ 满7天+精准双尺：个人30天中位数 + 群体基线永久兜底';
          stageCol = '#7c3aed';
        }
        var relPop = todayRate / POP;
        var relSelf = todayRate / Math.max(0.1, selfBase);
        var tier = { code: 'S0 正常', bg: '#dcfce7', c: '#166534', stroke: '#22c55e', why: '双尺子均在正常范围' };
        if (curScen === 'border') {
          if (curDay <= 4) {
            tier = { code: 'S0 正常', bg: '#dcfce7', c: '#166534', stroke: '#22c55e', why: '单日微超被平滑+防抖滤除，不打扰！' };
          } else {
            tier = { code: 'S1 轻度', bg: '#fef3c7', c: '#92400e', stroke: '#f59e0b', why: curDay >= 7 ? '群体基线永久兜底，稳守S1不回跳！' : '连续≥2天超线，确认升档 S1！' };
          }
        } else if (curScen === 'sick_s1') {
          tier = { code: 'S1 轻度', bg: '#fef3c7', c: '#92400e', stroke: '#f59e0b', why: curDay >= 7 ? '群体基线永久兜底，稳守S1不漏报！' : '进入Whistle偏高档(114~315s/天)' };
        } else if (relPop >= 2.8 || todayRate >= 1.8) {
          tier = { code: 'S2 重度', bg: '#fee2e2', c: '#991b1b', stroke: '#ef4444', why: curScen === 'sick' && curDay >= 7 ? '群体基线永久兜底抓出！' : '进入Whistle重度档(>315s/天)' };
        } else if (relPop >= 1.4 || relSelf >= 2.2) {
          tier = { code: 'S1 轻度', bg: '#fef3c7', c: '#92400e', stroke: '#f59e0b', why: curScen === 'adapt' && curDay <= 2 ? '前2天适应期偏高(观察)' : '进入Whistle偏高档，提前预警' };
        }

        // Weight bar SVG
        var barW = 410;
        var popPx = curDay >= 7 ? 120 : Math.round(barW * popW / 100);
        var selfPx = barW - popPx;
        var weightBar = curDay >= 7
          ? '<rect x="24" y="34" width="278" height="14" rx="7" fill="#8b5cf6"/>' +
            '<rect x="308" y="34" width="126" height="14" rx="7" fill="#06b6d4"/>' +
            '<text x="163" y="44.5" text-anchor="middle" font-size="9.5" fill="#fff" font-weight="700">个人近30天中位数 100%主尺</text>' +
            '<text x="371" y="44.5" text-anchor="middle" font-size="9.5" fill="#fff" font-weight="700">+ 群体基线永久兜底</text>'
          : (popPx > 0 ? '<rect x="24" y="34" width="' + popPx + '" height="14" rx="7" fill="#06b6d4"/>' : '') +
            (selfPx > 0 ? '<rect x="' + (24 + popPx + 2) + '" y="34" width="' + Math.max(0, selfPx - 2) + '" height="14" rx="7" fill="#8b5cf6"/>' : '') +
            (popPx >= 64 ? '<text x="' + (24 + popPx/2) + '" y="44.5" text-anchor="middle" font-size="9.5" fill="#fff" font-weight="700">群体 ' + popW + '%</text>' : '') +
            (selfPx >= 64 ? '<text x="' + (24 + popPx + selfPx/2) + '" y="44.5" text-anchor="middle" font-size="9.5" fill="#fff" font-weight="700">个人 ' + selfW + '%</text>' : '');

        // Day bars
        var bars = '';
        for (var i = 0; i < 12; i++) {
          var r = rates[i];
          var x = 26 + i * 34;
          var h = Math.min(115, Math.max(10, Math.round(r * 44)));
          var y = 198 - h;
          var isFuture = (i + 1) > curDay && !(curDay === 0 && i === 0);
          var isCurr = (curDay === 0 && i === 0) || (i + 1 === curDay);
          var isDrop = trimmed && i < 2;
          var fill = isFuture ? '#e2e8f0' : isDrop ? '#fde68a' : r >= 1.5 ? '#f87171' : r >= 0.7 ? '#fbbf24' : '#4ade80';
          bars += '<rect x="' + x + '" y="' + y + '" width="24" height="' + h + '" rx="4" fill="' + fill + '" ' +
            (isCurr ? 'stroke="#1e3a8a" stroke-width="2.2"' : isDrop ? 'stroke="#d97706" stroke-dasharray="3,2"' : '') + '/>';
          if (isDrop) {
            bars += '<line x1="' + x + '" y1="' + y + '" x2="' + (x+24) + '" y2="' + (y+h) + '" stroke="#b45309" stroke-width="1.8"/>';
          }
          bars += '<text x="' + (x+12) + '" y="214" text-anchor="middle" font-size="9.5" fill="' + (isCurr?'#1e3a8a':'#64748b') + '" font-weight="' + (isCurr?'700':'400') + '">D' + (i+1) + '</text>';
        }
        var yPop = 198 - Math.round(POP * 44);
        var ySelf = Math.max(76, 198 - Math.round(selfBase * 44));

        stageEl.innerHTML =
          '<svg viewBox="0 0 640 232" style="width:100%;height:auto;display:block">' +
          '<text x="24" y="22" font-size="12" font-weight="700" fill="' + stageCol + '">' + stageTxt + '</text>' +
          weightBar +
          (trimmed ? '<rect x="24" y="54" width="286" height="20" rx="5" fill="#fef3c7" stroke="#f59e0b"/><text x="167" y="67.5" text-anchor="middle" font-size="10.5" fill="#b45309" font-weight="700">✨ 满5天触发自检：前2天 >1.5× 已自动剔除，不污染基线！</text>' : '') +
          bars +
          '<line x1="20" y1="' + yPop + '" x2="438" y2="' + yPop + '" stroke="#0891b2" stroke-width="1.6" stroke-dasharray="4,3"/>' +
          '<text x="438" y="' + (yPop - 4) + '" text-anchor="end" font-size="9.5" fill="#0e7490" font-weight="700">群体0.65</text>' +
          (curDay >= 1 ? '<line x1="20" y1="' + ySelf + '" x2="438" y2="' + ySelf + '" stroke="#7c3aed" stroke-width="1.8" stroke-dasharray="5,3"/><text x="24" y="' + (ySelf - 4) + '" font-size="9.5" fill="#6d28d9" font-weight="700">个人基线 ' + selfBase.toFixed(2) + '</text>' : '') +
          // Right Verdict Card
          '<rect x="454" y="20" width="174" height="194" rx="12" fill="#fff" stroke="' + tier.stroke + '" stroke-width="2.2"/>' +
          '<text x="541" y="42" text-anchor="middle" font-size="11.5" fill="#475569" font-weight="700">当日 AI 综合输出</text>' +
          '<rect x="476" y="52" width="130" height="36" rx="8" fill="' + tier.bg + '"/>' +
          '<text x="541" y="76" text-anchor="middle" font-size="18" font-weight="800" fill="' + tier.c + '">' + tier.code + '</text>' +
          '<text x="541" y="108" text-anchor="middle" font-size="11" fill="#334155">当日频率：<tspan font-weight="700">' + todayRate.toFixed(2) + '</tspan> 次/h</text>' +
          '<text x="541" y="128" text-anchor="middle" font-size="11" fill="#0e7490">相对群体：<tspan font-weight="700">' + relPop.toFixed(1) + '×</tspan></text>' +
          '<text x="541" y="148" text-anchor="middle" font-size="11" fill="#6d28d9">相对自身：<tspan font-weight="700">' + relSelf.toFixed(1) + '×</tspan></text>' +
          '<rect x="464" y="164" width="154" height="38" rx="6" fill="#f8fafc"/>' +
          '<text x="541" y="187" text-anchor="middle" font-size="10.2" fill="' + tier.c + '" font-weight="700">' + tier.why + '</text>' +
          '</svg>';

        if (curScen === 'border') {
          if (curDay <= 4) {
            noteEl.innerHTML = '<b>卡在 S0/S1 边界（第 ' + curDay + ' 天，' + todayRate.toFixed(2) + ' 次/h）：</b>虽然今天或前天偶有单日微超 0.65 次/h，但隔天立刻回落，<b>3天平滑 + 连续2天防抖</b>直接把它稳住输出 <b>S0 正常</b>，绝不会今天报 S1、明天变 S0 来回打扰用户！';
          } else if (curDay <= 6) {
            noteEl.innerHTML = '<b>真正持续轻度 S1（第 ' + curDay + ' 天，' + todayRate.toFixed(2) + ' 次/h）：</b>连续 ≥2 天稳定进入 Whistle 偏高档（114~315s/天），模型平滑确认升级为 <b>S1 轻度</b>，并温和提醒主人关注皮肤（同级 S1 持续期不重复轰炸推送）。';
          } else {
            noteEl.innerHTML = '<b>满 ' + curDay + ' 天持续 S1（个人基线已涨到 ' + selfBase.toFixed(2) + ' 次/h）：</b>虽然相对自身仅 <b>' + relSelf.toFixed(1) + '×</b>，但因为<b>健康群体基线（0.65 次/h）与 Whistle 总秒数永久保留不撤掉</b>，依然稳稳保持 <b>S1 轻度</b>，不会因为个人基线抬高就莫名跳回 S0！';
          }
        } else if (curScen === 'sick_s1') {
          if (curDay === 0) {
            noteEl.innerHTML = '<b>第 0 天（一戴上即轻度 S1）：</b>刚戴上项圈就持续抓挠 <b>' + todayRate.toFixed(2) + ' 次/h</b>（健康群体基线 0.65 次/h 的 <b>' + relPop.toFixed(1) + ' 倍</b>，落入 Whistle 偏高档 114~315s/天），首日即识别为 <b>S1 轻度</b>，不会空窗。';
          } else if (curDay <= 6) {
            noteEl.innerHTML = '<b>第 ' + curDay + ' 天（贝叶斯平滑过渡 · S1 轻度）：</b>群体占 <b>' + popW + '%</b>、个人占 <b>' + selfW + '%</b>，个人融合基线为 <b>' + selfBase.toFixed(2) + ' 次/h</b>；同时健康群体基线（<b>' + relPop.toFixed(1) + '×</b>）与 Whistle 总秒数稳定指向 <b>S1 轻度</b>，不会来回跳档。';
          } else {
            noteEl.innerHTML = '<b>满 ' + curDay + ' 天（双尺子永久并行 · 稳守 S1）：</b>虽然个人自身基线已随习惯抬升到 <b>' + selfBase.toFixed(2) + ' 次/h</b>（相对自身仅 <b>' + relSelf.toFixed(1) + '×</b>），但因为<b>健康群体基线（0.65 次/h）永久不撤掉</b>，系统仍一眼认出它稳定处于 Whistle 偏高档（<b>' + relPop.toFixed(1) + '×</b>），稳稳输出 <b>S1 轻度</b>不漏报！';
          }
        } else if (curDay === 0) {
          noteEl.innerHTML = '<b>第 0 天（冷启动）：</b>还没攒出完整佩戴 ≥16h 的天数，系统 <b>100% 用健康群体基线（0.65 次/h，对应 Whistle 健康两档上界 ≤113s/天）</b>判断，保证新狗戴上第一天就能立刻给出 <b>' + tier.code + '</b>，不会空窗。';
        } else if (curDay <= 6) {
          noteEl.innerHTML = '<b>第 ' + curDay + ' 天（贝叶斯平滑过渡）：</b>按公式 <code>(天数×个人中位数 + 2×群体基线) / (天数+2)</code> 融合，当前群体占 <b>' + popW + '%</b>、个人占 <b>' + selfW + '%</b>，个人融合基线为 <b>' + selfBase.toFixed(2) + ' 次/h</b>。' + (trimmed ? ' <b>并且已满 5 天，自动发现前 2 天比后面高 1.5 倍以上，已自动剔除前 2 天适应期误挠！</b>' : ' 等攒满 5 天后会自动回头检查前 2 天是否为新项圈适应期误挠。');
        } else {
          noteEl.innerHTML = '<b>满 ' + curDay + ' 天（双尺子永久并行）：</b>个人自身基线已切为近 30 天完整天中位数（<b>' + selfBase.toFixed(2) + ' 次/h</b>），但<b>健康群体基线（0.65 次/h）绝不撤掉</b>——即使病狗每天都挠 2.2 次/h 导致自身中位数很高，群体基线仍一眼抓出它是正常狗的 <b>' + relPop.toFixed(1) + ' 倍</b>（落入 Whistle 重度档），稳稳输出 <b>' + tier.code + '</b>！';
        }
      }
      render();
    },

    vet: function(){
      titleEl.textContent = '🩺 评测标准答案来源（兽医看实拍照片定级）';
      function render(step){
        var c1 = step === 1 ? '#f59e0b' : '#cbd5e1', bg1 = step === 1 ? '#fef3c7' : '#f8fafc';
        var c2 = step === 2 ? '#22c55e' : '#cbd5e1', bg2 = step === 2 ? '#dcfce7' : '#f8fafc';
        var c3 = step === 3 ? '#0284c7' : '#cbd5e1', bg3 = step === 3 ? '#e0f2fe' : '#f8fafc';
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 190" style="width:100%;height:auto;display:block">' +
          '<rect x="20" y="34" width="168" height="106" rx="12" fill="' + bg1 + '" stroke="' + c1 + '" stroke-width="' + (step===1?3:1.5) + '"/>' +
          '<text x="104" y="68" text-anchor="middle" font-size="22">📷</text>' +
          '<text x="104" y="96" text-anchor="middle" font-size="14" font-weight="700" fill="#92400e">① 每日皮肤实拍图</text>' +
          '<text x="104" y="118" text-anchor="middle" font-size="11.5" fill="#64748b">腹部/背部/耳部高清照</text>' +
          '<path d="M 196 87 L 228 87" stroke="#64748b" stroke-width="2.5" stroke-dasharray="5,4" class="svg-dash"/>' +
          '<rect x="236" y="34" width="168" height="106" rx="12" fill="' + bg2 + '" stroke="' + c2 + '" stroke-width="' + (step===2?3:1.5) + '"/>' +
          '<text x="320" y="68" text-anchor="middle" font-size="22">🩺</text>' +
          '<text x="320" y="96" text-anchor="middle" font-size="14" font-weight="700" fill="#166534">② 兽医独立定级</text>' +
          '<text x="320" y="118" text-anchor="middle" font-size="11.5" fill="#64748b">S0 正常 / S1 轻度 / S2 重度</text>' +
          '<text x="428" y="92" text-anchor="middle" font-size="14" font-weight="700" fill="#475569">VS</text>' +
          '<rect x="452" y="34" width="168" height="106" rx="12" fill="' + bg3 + '" stroke="' + c3 + '" stroke-width="' + (step===3?3:1.5) + '"/>' +
          '<text x="536" y="68" text-anchor="middle" font-size="22">⌚</text>' +
          '<text x="536" y="96" text-anchor="middle" font-size="14" font-weight="700" fill="#0369a1">③ 项圈纯数据盲测</text>' +
          '<text x="536" y="118" text-anchor="middle" font-size="11.5" fill="#64748b">不看照片，只凭抓挠行为判档</text>' +
          '<text x="320" y="172" text-anchor="middle" font-size="12" fill="#475569">严格“闭卷考试”：测试集狗从未参与训练，且模型完全看不到皮肤照片</text>' +
          '</svg>';
        var notes = {
          1: '<b>步骤 ① 实拍留底：</b>工作人员定期拍摄每只狗的皮肤实拍图；若当天拍了多张照片，采用多数投票取最严重一致等级；若当天漏拍，仅允许借用 ±1 天邻近实拍图。',
          2: '<b>步骤 ② 兽医判卷：</b>由专业兽医根据皮肤红斑、皮屑、脱毛、结痂面积逐日评定 S0（正常）/ S1（轻度）/ S2（重度），作为评测“标准答案”。',
          3: '<b>步骤 ③ 项圈盲测：</b>AI 模型只输入项圈采集的抓挠频率、时长、夜间占比等行为数据，完全不看照片，最后逐日与兽医答案核对准确率。'
        };
        noteEl.innerHTML = notes[step];
      }
      makeBtnGroup([
        { label: '① 每日皮肤实拍', val: 1 },
        { label: '② 兽医独立定级', val: 2 },
        { label: '③ 项圈盲测核对', val: 3 }
      ], 2, render);
      render(2);
    },

    disconnect: function(){
      titleEl.textContent = '📡 蓝牙断联丢包压测（拖动滑块模拟不同丢包率）';
      var dropOrder = [2, 7, 10, 4, 1, 9, 5, 11, 0, 6, 3, 8];
      function render(pct){
        var nDrop = Math.round(12 * pct / 100);
        var dropped = dropOrder.slice(0, nDrop);
        var keep = 12 - nDrop;
        var estCons = pct <= 25 ? (100 - pct * 0.08).toFixed(1) : (98 - (pct - 25) * 0.35).toFixed(1);
        var blocks = '';
        for (var i = 0; i < 12; i++) {
          var isDrop = dropped.indexOf(i) >= 0;
          var x = 24 + i * 36;
          blocks += isDrop
            ? '<rect x="' + x + '" y="68" width="28" height="44" rx="5" fill="#fee2e2" stroke="#ef4444" stroke-dasharray="3,2"/><text x="' + (x+14) + '" y="96" text-anchor="middle" font-size="16" font-weight="700" fill="#ef4444">×</text>'
            : '<rect x="' + x + '" y="68" width="28" height="44" rx="5" fill="#3b82f6"/><text x="' + (x+14) + '" y="95" text-anchor="middle" font-size="10" font-weight="700" fill="#fff">' + (i*2) + 'h</text>';
        }
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 175" style="width:100%;height:auto;display:block">' +
          '<text x="24" y="42" font-size="13" font-weight="700" fill="#334155">全天 24 小时佩戴分片（保留 ' + keep + '/12 段，随机丢失 ' + nDrop + ' 段）</text>' +
          blocks +
          '<path d="M 466 90 L 498 90" stroke="#64748b" stroke-width="2.5" stroke-dasharray="5,4" class="svg-dash"/>' +
          '<rect x="506" y="56" width="114" height="68" rx="10" fill="' + (pct<=35?'#dcfce7':'#fef3c7') + '" stroke="' + (pct<=35?'#22c55e':'#f59e0b') + '" stroke-width="2"/>' +
          '<text x="563" y="84" text-anchor="middle" font-size="12" fill="#475569">结论一致率</text>' +
          '<text x="563" y="108" text-anchor="middle" font-size="18" font-weight="700" fill="' + (pct<=35?'#15803d':'#b45309') + '">' + estCons + '%</text>' +
          '<text x="24" y="146" font-size="11.5" fill="#64748b">蓝块 = 正常上传时段　　红虚线 × = 模拟蓝牙断连丢包时段（按有效佩戴小时折算频率）</text>' +
          '</svg>';
        noteEl.innerHTML = '<b>当前模拟丢包率 ' + pct + '%：</b>因为模型按<b>有效佩戴小时</b>归一化计算抓挠频率，且结合 3 天平滑走势，即使全天随机漏传 ' + pct + '% 的数据，皮肤评级结论仍能保持约 <b>' + estCons + '%</b> 一致。';
      }
      makeSlider('随机蓝牙丢包率', 0, 50, 5, DEFAULT_DROP, '%', render);
      render(DEFAULT_DROP);
    },

    noise: function(){
      titleEl.textContent = '🎛️ 上游抓挠识别噪声压测（拖动滑块改变误差幅度）';
      function render(pct){
        var baseW = 240;
        var halfW = Math.max(4, Math.round(baseW * pct / 100));
        var bandX = 36 + baseW - halfW;
        var bandW = halfW * 2;
        var lo = (2.0 * (1 - pct/100)).toFixed(2);
        var hi = (2.0 * (1 + pct/100)).toFixed(2);
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 180" style="width:100%;height:auto;display:block">' +
          '<text x="36" y="34" font-size="13" font-weight="700" fill="#334155">上游模型识别到的抓挠频率（真实值 2.00 次/h，当前波动 ±' + pct + '%）</text>' +
          '<text x="' + (36 + baseW) + '" y="62" text-anchor="middle" font-size="12" font-weight="700" fill="#b45309">误差区间：' + lo + ' ~ ' + hi + ' 次/h</text>' +
          '<rect x="36" y="76" width="380" height="24" rx="12" fill="#e2e8f0"/>' +
          '<rect x="36" y="76" width="' + baseW + '" height="24" rx="12" fill="#0ea5e9"/>' +
          '<rect x="' + bandX + '" y="68" width="' + bandW + '" height="40" rx="6" fill="rgba(245,158,11,0.28)" stroke="#f59e0b" stroke-width="2" stroke-dasharray="4,3"/>' +
          '<line x1="' + (36+baseW) + '" y1="64" x2="' + (36+baseW) + '" y2="112" stroke="#0369a1" stroke-width="2.5"/>' +
          '<path d="M 432 88 L 464 88" stroke="#64748b" stroke-width="2.5" stroke-dasharray="5,4" class="svg-dash"/>' +
          '<rect x="474" y="54" width="144" height="68" rx="10" fill="#eff6ff" stroke="#3b82f6" stroke-width="2"/>' +
          '<text x="546" y="82" text-anchor="middle" font-size="12.5" font-weight="700" fill="#1d4ed8">皮肤评级结果</text>' +
          '<text x="546" y="106" text-anchor="middle" font-size="15" font-weight="700" fill="#15803d">' + (pct<=25?'稳稳判为 S2 ✓':'轻微边界波动') + '</text>' +
          '<text x="36" y="148" font-size="11.5" fill="#64748b">上游抓挠模型不可能 100% 完美，可能偶发把甩头误报成抓挠，或漏掉轻挠；皮肤模型通过多指标联合判断抵消误差。</text>' +
          '</svg>';
        noteEl.innerHTML = '<b>当前模拟上游波动 ±' + pct + '%：</b>即使上游抓挠次数在 <b>' + lo + ' ~ ' + hi + ' 次/h</b> 之间随机多报或漏报，由于皮肤模型综合了夜间占比、总时长、多天平滑走势等 8 项特征，不会被单一指标的轻微误差带偏。';
      }
      makeSlider('上游抓挠识别误差', 0, 30, 5, DEFAULT_NOISE, '%', render);
      render(DEFAULT_NOISE);
    },

    jitter: function(){
      titleEl.textContent = '🛡️ 防单日抖动平滑（切换对比“开启防抖”与“关闭防抖”）';
      function render(on){
        var ys = [130, 128, 46, 126, 130, 128, 129];
        var rawPts = ys.map(function(y, i){ return (56 + i*84) + ',' + y; }).join(' ');
        var outPts = on ? '56,130 140,128 224,127 308,126 392,130 476,128 560,129' : rawPts;
        var days = ['D1','D2','D3(偶发)','D4','D5','D6','D7'];
        var nodes = ys.map(function(y, i){
          var x = 56 + i*84;
          var isSpike = i === 2;
          var col = isSpike ? (on ? '#94a3b8' : '#ef4444') : '#22c55e';
          return '<circle cx="' + x + '" cy="' + y + '" r="' + (isSpike?13:11) + '" fill="' + (isSpike && on ? '#fee2e2' : col) + '" stroke="' + (isSpike?'#ef4444':'#fff') + '" stroke-width="2" ' + (isSpike&&on?'stroke-dasharray="3,2"':'') + '/>' +
            '<text x="' + x + '" y="' + (y+4) + '" text-anchor="middle" font-size="10.5" font-weight="700" fill="' + (isSpike&&on?'#dc2626':'#fff') + '">' + (isSpike ? (on?'滤除':'误报') : 'S0') + '</text>' +
            '<text x="' + x + '" y="168" text-anchor="middle" font-size="11" fill="#64748b">' + days[i] + '</text>';
        }).join('');
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 185" style="width:100%;height:auto;display:block">' +
          '<text x="32" y="24" font-size="12.5" font-weight="700" fill="' + (on?'#15803d':'#dc2626') + '">' + (on ? '✅ 已开启防抖：D3 单天偶发高抓被平滑滤除，不乱发报警' : '⚠️ 未开启防抖：D3 单天偶发挠得多立刻弹出“异常报警”，D4 又变正常') + '</text>' +
          '<polyline points="' + rawPts + '" fill="none" stroke="#cbd5e1" stroke-width="2" stroke-dasharray="5,4"/>' +
          '<polyline points="' + outPts + '" fill="none" stroke="' + (on?'#16a34a':'#ef4444') + '" stroke-width="3.2"/>' +
          nodes +
          '</svg>';
        noteEl.innerHTML = on
          ? '<b>开启防抖（连续 2 天确认）：</b>如果狗狗只是 D3 那天蹭痒或沾了草屑多挠了几下，D4 立刻恢复正常，系统会将其判定为“单日偶发抖动”并自动过滤，避免反复误报打扰主人。'
          : '<b>关闭防抖（单日即切档）：</b>只要单天抓挠略微冲高，系统当天就立刻报警、第二天又撤销，导致推送“一惊一乍”，用户体验极差。';
      }
      makeBtnGroup([
        { label: '✅ 开启防抖（连续2天确认）', val: true },
        { label: '⚠️ 关闭防抖（单日即报警）', val: false }
      ], DEFAULT_ANTI, render);
      render(DEFAULT_ANTI);
    },

    pop_base: function(){
      titleEl.textContent = '📏 尺子① 健康群体基线 × Whistle 4 档参考体系（拖动滑块体验）';
      function render(rate){
        var base = 0.65;
        var ratio = (rate / base).toFixed(1);
        var estSec = Math.round(rate * 24 * 7.2);
        var wTier = estSec < 52
          ? { w: '① Infrequent 极少 (<52s/天)', s: 'S0 正常', c: '#15803d', bg: '#dcfce7', idx: 0 }
          : estSec <= 113
          ? { w: '② Occasional 偶尔 (53~113s/天)', s: 'S0 正常', c: '#166534', bg: '#bbf7d0', idx: 1 }
          : estSec <= 315
          ? { w: '③ Elevated 偏高 (114~315s/天)', s: 'S1 轻度预警', c: '#b45309', bg: '#fef3c7', idx: 2 }
          : { w: '④ Severe 重度 (>315s/天)', s: 'S2 重度异常', c: '#dc2626', bg: '#fee2e2', idx: 3 };
        var ptrX = Math.max(44, Math.min(596, Math.round(30 + (Math.min(estSec, 450) / 450) * 580)));
        var zones = [
          { x: 30,  w: 118, bg: '#dcfce7', st: '#22c55e', t1: '① 极少 Infrequent', t2: '< 52 秒/天 (<0.3次/h)', m: '→ 我方 S0 正常' },
          { x: 154, w: 136, bg: '#bbf7d0', st: '#16a34a', t1: '② 偶尔 Occasional', t2: '53~113 秒/天 (≤0.65次/h)', m: '→ 我方 S0 正常' },
          { x: 296, w: 156, bg: '#fef3c7', st: '#f59e0b', t1: '③ 偏高 Elevated', t2: '114~315 秒/天 (0.65~1.8/h)', m: '→ 我方 S1 轻度' },
          { x: 458, w: 152, bg: '#fee2e2', st: '#ef4444', t1: '④ 重度 Severe', t2: '> 315 秒/天 (>1.8次/h)', m: '→ 我方 S2 重度' }
        ];
        var zSvg = zones.map(function(z, i){
          var active = i === wTier.idx;
          return '<rect x="' + z.x + '" y="74" width="' + z.w + '" height="76" rx="8" fill="' + z.bg + '" stroke="' + z.st + '" stroke-width="' + (active?3:1.2) + '"/>' +
            '<text x="' + (z.x+z.w/2) + '" y="96" text-anchor="middle" font-size="11" font-weight="700" fill="#0f172a">' + z.t1 + '</text>' +
            '<text x="' + (z.x+z.w/2) + '" y="116" text-anchor="middle" font-size="9.5" fill="#475569">' + z.t2 + '</text>' +
            '<text x="' + (z.x+z.w/2) + '" y="138" text-anchor="middle" font-size="10.5" font-weight="700" fill="' + z.st + '">' + z.m + '</text>';
        }).join('');
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 205" style="width:100%;height:auto;display:block">' +
          '<rect x="30" y="10" width="580" height="32" rx="8" fill="' + wTier.bg + '"/>' +
          '<text x="320" y="30" text-anchor="middle" font-size="12.5" font-weight="700" fill="' + wTier.c + '">当前：' + rate.toFixed(2) + ' 次/h（约 ' + estSec + ' 秒/天 · 健康基线 ' + ratio + '×）→ ' + wTier.w + ' → ' + wTier.s + '</text>' +
          zSvg +
          '<line x1="293" y1="54" x2="293" y2="176" stroke="#0891b2" stroke-width="2.2" stroke-dasharray="5,3" class="svg-dash"/>' +
          '<text x="293" y="192" text-anchor="middle" font-size="11" font-weight="700" fill="#0e7490">▲ 健康群体先验基线：0.65 次/h（113 秒/天，Whistle 健康两档上界）</text>' +
          '<polygon points="' + (ptrX-7) + ',58 ' + (ptrX+7) + ',58 ' + ptrX + ',71" fill="' + wTier.c + '"/>' +
          '<circle cx="' + ptrX + '" cy="54" r="5" fill="' + wTier.c + '" class="svg-pulse"/>' +
          '</svg>';
        noteEl.innerHTML = '<b>为什么参考 Whistle 4 档？</b>国际主流宠物项圈 Whistle 基于百万只狗数据把全天抓挠分为 4 档：<b>①极少(&lt;52s)</b>、<b>②偶尔(53~113s)</b>、<b>③偏高(114~315s)</b>、<b>④重度(&gt;315s)</b>。我们以健康两档上界 <b>0.65 次/h（≈113s/天）</b>作为群体先验基线，把前两档映射为 <b>S0 正常</b>、偏高映射为 <b>S1 轻度</b>、重度映射为 <b>S2 重度</b>，一戴上就能抓出已经生病的狗！';
      }
      makeSlider('当前狗抓挠频率', 0.1, 3.0, 0.1, 2.2, ' 次/h', render);
      render(2.2);
    },

    self_base: function(){
      titleEl.textContent = '📏 尺子② 个人自身基线（切换 3 种真实病程场景）';
      var SCENES = {
        stable: { pts: [128,125,131,126,129,124,130,127], col: '#16a34a', tag: '围绕自身基线平稳波动 → S0 正常', note: '<b>场景：平时平稳。</b>狗狗每天抓挠都围绕自己近 30 天中位数上下微调，没有明显抬头，判定为稳定健康。' },
        worse:  { pts: [130,128,129,125,86,62,48,42], col: '#dc2626', tag: '相对自己突然抬头 3× → 早期抓出恶化！', note: '<b>场景：平时安静突然恶化。</b>有些狗天生很安静（平时仅 0.2 次/h），一旦涨到 0.8 次/h 虽然还不算极端高，但已是它自己平时的 4 倍！个人基线能第一时间预警早期发病。' },
        heal:   { pts: [54,50,56,52,82,106,122,130], col: '#0284c7', tag: '药浴/治疗后持续回落 → 直观验证疗效！', note: '<b>场景：药浴/治疗后好转。</b>例如佛山狗场 12-03 统一药浴后，病狗抓挠频率相对自身基线明显回落 30%~75%，用个人基线能清晰追踪康复进度。' }
      };
      function render(key){
        var s = SCENES[key];
        var poly = s.pts.map(function(y, i){ return (48 + i*78) + ',' + y; }).join(' ');
        var dots = s.pts.map(function(y, i){
          var x = 48 + i*78;
          return '<circle cx="' + x + '" cy="' + y + '" r="5" fill="' + s.col + '"/><text x="' + x + '" y="172" text-anchor="middle" font-size="11" fill="#64748b">D' + (i+1) + '</text>';
        }).join('');
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 190" style="width:100%;height:auto;display:block">' +
          '<text x="32" y="24" font-size="13" font-weight="700" fill="' + s.col + '">' + s.tag + '</text>' +
          '<line x1="30" y1="128" x2="610" y2="128" stroke="#7c3aed" stroke-width="2" stroke-dasharray="6,4" class="svg-dash"/>' +
          '<text x="34" y="148" font-size="11.5" font-weight="700" fill="#6d28d9">它自己平时水平（近 30 天中位数基线）</text>' +
          '<polyline points="' + poly + '" fill="none" stroke="' + s.col + '" stroke-width="3.2"/>' +
          dots +
          '</svg>';
        noteEl.innerHTML = s.note;
      }
      makeBtnGroup([
        { label: '😌 平时平稳', val: 'stable' },
        { label: '🚨 突然恶化 ↑', val: 'worse' },
        { label: '🛁 药浴后好转 ↓', val: 'heal' }
      ], 'worse', render);
      render('worse');
    },

    ema3: function(){
      titleEl.textContent = '📈 3天平滑抓挠频率（拖动滑块制造单日毛刺，观察橙线稳态）';
      function render(spike){
        var raw = [0.4, 0.45, spike, 0.5, 0.45, 0.5, 0.48];
        var ema = [];
        for (var i = 0; i < raw.length; i++) {
          ema.push(i === 0 ? raw[0] : ema[i-1] * 0.5 + raw[i] * 0.5);
        }
        var toY = function(v){ return Math.max(26, Math.min(156, 158 - v * 46)); };
        var rawPts = raw.map(function(v, i){ return (52 + i*88) + ',' + Math.round(toY(v)); }).join(' ');
        var emaPts = ema.map(function(v, i){ return (52 + i*88) + ',' + Math.round(toY(v)); }).join(' ');
        var labels = raw.map(function(v, i){
          var x = 52 + i*88;
          return '<circle cx="' + x + '" cy="' + Math.round(toY(v)) + '" r="4" fill="#94a3b8"/>' +
            '<circle cx="' + x + '" cy="' + Math.round(toY(ema[i])) + '" r="5" fill="#f59e0b"/>' +
            '<text x="' + x + '" y="176" text-anchor="middle" font-size="11" fill="#64748b">D' + (i+1) + '</text>';
        }).join('');
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 190" style="width:100%;height:auto;display:block">' +
          '<text x="32" y="22" font-size="12" fill="#64748b">灰虚线 = 原始单日抓挠（D3 偶发冲高到 ' + spike.toFixed(1) + ' 次/h）</text>' +
          '<text x="356" y="22" font-size="12" font-weight="700" fill="#d97706">橙实线 = 3天平滑走势（峰值仅 ' + ema[2].toFixed(2) + ' 次/h）</text>' +
          '<polyline points="' + rawPts + '" fill="none" stroke="#cbd5e1" stroke-width="2.2" stroke-dasharray="5,4"/>' +
          '<polyline points="' + emaPts + '" fill="none" stroke="#f59e0b" stroke-width="3.5"/>' +
          labels +
          '</svg>';
        noteEl.innerHTML = '<b>对比效果：</b>D3 原始单日抓挠突然飙到 <b>' + spike.toFixed(1) + ' 次/h</b>，但经过 3 天指数加权平滑后，橙色真实走势线仅温和抬升至 <b>' + ema[2].toFixed(2) + ' 次/h</b> 并迅速回落，帮模型分清“偶发毛刺”与“真正持续加重”。';
      }
      makeSlider('D3 单日偶发毛刺高度', 0.5, 2.8, 0.1, 2.2, ' 次/h', render);
      render(2.2);
    },

    whistle: function(){
      titleEl.textContent = '⏱️ 每日抓挠总秒数（对标 Whistle 4 档参考标准）';
      var curSec = 210;
      ctrlEl.innerHTML = '';
      var row1 = document.createElement('div');
      row1.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;width:100%;margin-bottom:6px';
      var presets = [
        { s: 28,  t: '① 极少 (<52s) · 28s' },
        { s: 85,  t: '② 偶尔 (53~113s) · 85s' },
        { s: 210, t: '③ 偏高 (114~315s) · 210s' },
        { s: 420, t: '④ 重度 (>315s) · 420s' }
      ];
      var rng;
      presets.forEach(function(p){
        var b = document.createElement('button');
        b.className = 'dmodal-btn' + (p.s === curSec ? ' active' : '');
        b.textContent = p.t;
        b.onclick = function(){
          curSec = p.s;
          rng.value = p.s;
          Array.from(row1.querySelectorAll('.dmodal-btn')).forEach(function(x){ x.classList.remove('active'); });
          b.classList.add('active');
          render();
        };
        row1.appendChild(b);
      });
      var row2 = document.createElement('div');
      row2.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%';
      var lbl = document.createElement('span'); lbl.style.fontWeight = '700'; lbl.textContent = '24h 折算抓挠总秒数：';
      rng = document.createElement('input'); rng.type = 'range'; rng.min = 0; rng.max = 500; rng.step = 5; rng.value = curSec;
      rng.style.cssText = 'flex:1;min-width:160px;accent-color:#1677ff';
      var sVal = document.createElement('span'); sVal.style.cssText = 'font-weight:700;color:#1677ff;min-width:74px';
      rng.oninput = function(){ curSec = parseInt(rng.value, 10); render(); };
      row2.appendChild(lbl); row2.appendChild(rng); row2.appendChild(sVal);
      ctrlEl.appendChild(row1); ctrlEl.appendChild(row2);

      function render(){
        sVal.textContent = curSec + ' 秒/天';
        var info = curSec < 52
          ? { idx: 0, w: '① Infrequent 极少 (<52s)', s: 'S0 正常', col: '#22c55e', bg: '#dcfce7', note: '<b>① Whistle 极少档（&lt;52 秒/天）→ 我方 S0 正常：</b>全天偶尔轻挠几下，属于最健康的正常水平。' }
          : curSec <= 113
          ? { idx: 1, w: '② Occasional 偶尔 (53~113s)', s: 'S0 正常', col: '#16a34a', bg: '#bbf7d0', note: '<b>② Whistle 偶尔档（53~113 秒/天）→ 我方 S0 正常：</b>仍在健康群体正常波动范围内（对应 ≤0.65 次/h）。' }
          : curSec <= 315
          ? { idx: 2, w: '③ Elevated 偏高 (114~315s)', s: 'S1 轻度预警', col: '#f59e0b', bg: '#fef3c7', note: '<b>③ Whistle 偏高档（114~315 秒/天）→ 我方 S1 轻度：</b>全天累计抓挠超过 2~5 分钟，皮肤大概率已出现轻度瘙痒或早期炎症，需关注或检查皮肤。' }
          : { idx: 3, w: '④ Severe 重度 (>315s)', s: 'S2 重度异常', col: '#ef4444', bg: '#fee2e2', note: '<b>④ Whistle 重度档（&gt;315 秒/天）→ 我方 S2 重度：</b>全天累计猛挠超过 5 分钟！相比只数“次数”，总秒数口径能把“每次抓半分钟的狂挠狗”一眼与轻挠区分开。' };
        var barLen = Math.min(360, Math.round((curSec / 500) * 360));
        var t52 = Math.round((52/500)*360), t113 = Math.round((113/500)*360), t315 = Math.round((315/500)*360);
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 192" style="width:100%;height:auto;display:block">' +
          '<text x="24" y="24" font-size="13" font-weight="700" fill="#0f172a">Whistle 4 档刻度 vs 当前 24h 累计抓挠时长：</text>' +
          // 4-tier background track
          '<rect x="24" y="46" width="' + t52 + '" height="26" rx="4" fill="#dcfce7"/>' +
          '<rect x="' + (24+t52) + '" y="46" width="' + (t113-t52) + '" height="26" fill="#bbf7d0"/>' +
          '<rect x="' + (24+t113) + '" y="46" width="' + (t315-t113) + '" height="26" fill="#fef3c7"/>' +
          '<rect x="' + (24+t315) + '" y="46" width="' + (360-t315) + '" height="26" rx="4" fill="#fee2e2"/>' +
          // Current fill bar
          '<rect x="24" y="88" width="360" height="22" rx="11" fill="#e2e8f0"/>' +
          '<rect x="24" y="88" width="' + Math.max(8, barLen) + '" height="22" rx="11" fill="' + info.col + '"/>' +
          // Threshold ticks
          '<line x1="' + (24+t52) + '" y1="42" x2="' + (24+t52) + '" y2="122" stroke="#16a34a" stroke-dasharray="3,2"/>' +
          '<line x1="' + (24+t113) + '" y1="42" x2="' + (24+t113) + '" y2="122" stroke="#0891b2" stroke-width="1.8" stroke-dasharray="3,2"/>' +
          '<line x1="' + (24+t315) + '" y1="42" x2="' + (24+t315) + '" y2="122" stroke="#dc2626" stroke-dasharray="3,2"/>' +
          '<text x="' + (24+t52) + '" y="136" text-anchor="middle" font-size="9.5" fill="#15803d">52s</text>' +
          '<text x="' + (24+t113) + '" y="136" text-anchor="middle" font-size="9.5" font-weight="700" fill="#0e7490">113s</text>' +
          '<text x="' + (24+t315) + '" y="136" text-anchor="middle" font-size="9.5" fill="#dc2626">315s</text>' +
          '<text x="24" y="164" font-size="11.5" fill="#475569">折算公式：当日抓挠总秒数 ÷ 有效佩戴小时 × 24h（自动抵消断联时长差异）</text>' +
          // Verdict box
          '<rect x="412" y="34" width="208" height="132" rx="12" fill="#fff" stroke="' + info.col + '" stroke-width="2.2"/>' +
          '<text x="516" y="58" text-anchor="middle" font-size="11.5" fill="#475569">Whistle 4档归属</text>' +
          '<text x="516" y="80" text-anchor="middle" font-size="12.5" font-weight="700" fill="' + info.col + '">' + info.w + '</text>' +
          '<rect x="444" y="94" width="144" height="36" rx="8" fill="' + info.bg + '"/>' +
          '<text x="516" y="118" text-anchor="middle" font-size="16" font-weight="800" fill="' + info.col + '">→ ' + info.s + '</text>' +
          '<text x="516" y="150" text-anchor="middle" font-size="11" fill="#64748b">当前累计 ' + curSec + ' 秒/天</text>' +
          '</svg>';
        noteEl.innerHTML = info.note;
      }
      render();
    },

    bridge: function(){
      titleEl.textContent = '🔗 断联桥接连抓天数（切换中间断联天数）';
      function render(gap){
        var ok = gap <= 2;
        var days = ['异常D1'];
        for (var g = 1; g <= gap; g++) days.push('断联' + g);
        days.push('异常D2');
        var stepW = Math.floor(420 / days.length);
        var boxes = days.map(function(lbl, i){
          var x = 24 + i * stepW;
          var isGap = lbl.indexOf('断联') === 0;
          return '<rect x="' + x + '" y="76" width="' + (stepW-10) + '" height="44" rx="7" fill="' + (isGap?'#f1f5f9':'#fee2e2') + '" stroke="' + (isGap?'#94a3b8':'#ef4444') + '" ' + (isGap?'stroke-dasharray="4,3"':'') + ' stroke-width="1.8"/>' +
            '<text x="' + (x + (stepW-10)/2) + '" y="103" text-anchor="middle" font-size="12" font-weight="700" fill="' + (isGap?'#64748b':'#dc2626') + '">' + lbl + '</text>';
        }).join('');
        var xStart = 24 + (stepW-10)/2;
        var xEnd = 24 + (days.length - 1) * stepW + (stepW-10)/2;
        var midX = (xStart + xEnd) / 2;
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 180" style="width:100%;height:auto;display:block">' +
          '<path d="M ' + xStart + ' 74 Q ' + midX + ' 16 ' + xEnd + ' 74" fill="none" stroke="' + (ok?'#16a34a':'#ef4444') + '" stroke-width="3" stroke-dasharray="6,4" class="svg-dash"/>' +
          '<text x="' + midX + '" y="36" text-anchor="middle" font-size="12.5" font-weight="700" fill="' + (ok?'#15803d':'#dc2626') + '">' + (ok ? '✅ 断联 ' + gap + ' 天 ≤ 2天，自动桥接不断链！' : '❌ 断联 ' + gap + ' 天 > 2天，超限重置归零') + '</text>' +
          boxes +
          '<text x="462" y="103" text-anchor="middle" font-size="18" fill="#64748b">→</text>' +
          '<rect x="482" y="66" width="136" height="64" rx="10" fill="' + (ok?'#dcfce7':'#f1f5f9') + '" stroke="' + (ok?'#16a34a':'#94a3b8') + '" stroke-width="2"/>' +
          '<text x="550" y="92" text-anchor="middle" font-size="12" fill="#475569">连续异常计数</text>' +
          '<text x="550" y="116" text-anchor="middle" font-size="18" font-weight="700" fill="' + (ok?'#166534':'#475569') + '">' + (ok ? '连续 2 天' : '重置为 1 天') + '</text>' +
          '<text x="24" y="158" font-size="11.5" fill="#64748b">真实养宠场景中，狗狗可能洗澡/充电/去户外导致 1~2 天没录到数据，桥接机制确保连续病程不会误清零。</text>' +
          '</svg>';
        noteEl.innerHTML = ok
          ? '<b>中间断联 ' + gap + ' 天（≤ 2 天自动桥接）：</b>虽然中间缺了 ' + gap + ' 天项圈数据，但前后两天都在高频抓挠，系统自动把它们“搭桥”连成<b>连续 2 天异常</b>，防止漏报持续患病的狗。'
          : '<b>中间断联 ' + gap + ' 天（> 2 天安全重置）：</b>间隔超过 2 天时，期间狗狗可能已经康复或状态改变，不再强行桥接，计数重新从 <b>1 天</b>开始算。';
      }
      makeBtnGroup([
        { label: '✅ 断联 1 天（自动桥接）', val: 1 },
        { label: '✅ 断联 2 天（仍桥接）', val: 2 },
        { label: '🔄 断联 4 天（重置归零）', val: 4 }
      ], 1, render);
      render(1);
    },

    wear_bias: function(){
      titleEl.textContent = '⚖️ 为什么用「次/h + 总秒数」& 防“只戴早起几小时误高”交互演示';
      var curH = 2;
      ctrlEl.innerHTML = '';
      var row1 = document.createElement('div');
      row1.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;width:100%;margin-bottom:6px';
      var presets = [
        { h: 2,  t: '🌅 只戴早起 7~9点 (2h，挠6次)' },
        { h: 10, t: '☀️ 只戴白天 7~17点 (10h，无夜间)' },
        { h: 20, t: '🌙 完整佩戴 20h (覆盖早起+白天+夜间)' }
      ];
      var rng;
      presets.forEach(function(p){
        var b = document.createElement('button');
        b.className = 'dmodal-btn' + (p.h === curH ? ' active' : '');
        b.textContent = p.t;
        b.onclick = function(){
          curH = p.h;
          rng.value = p.h;
          Array.from(row1.querySelectorAll('.dmodal-btn')).forEach(function(x){ x.classList.remove('active'); });
          b.classList.add('active');
          render();
        };
        row1.appendChild(b);
      });
      var row2 = document.createElement('div');
      row2.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%';
      var lbl = document.createElement('span'); lbl.style.fontWeight = '700'; lbl.textContent = '当日有效佩戴时长：';
      rng = document.createElement('input'); rng.type = 'range'; rng.min = 1; rng.max = 24; rng.step = 1; rng.value = curH;
      rng.style.cssText = 'flex:1;min-width:160px;accent-color:#1677ff';
      var hVal = document.createElement('span'); hVal.style.cssText = 'font-weight:700;color:#1677ff;min-width:68px';
      rng.oninput = function(){ curH = parseInt(rng.value, 10); render(); };
      row2.appendChild(lbl); row2.appendChild(rng); row2.appendChild(hVal);
      ctrlEl.appendChild(row1); ctrlEl.appendChild(row2);

      function render(){
        hVal.textContent = curH + ' 小时';
        // Healthy dog scratches 6 times during morning wake-up (7-9am), then ~0.2 times/h rest of day
        var evCnt = curH <= 2 ? 6 : Math.round(6 + (curH - 2) * 0.2);
        var rawRate = (evCnt / curH).toFixed(2);
        var rawDangerous = parseFloat(rawRate) >= 1.2;
        var shield = curH < 4
          ? { tag: '⚪ 断联跳过 (<4h)', col: '#475569', bg: '#f1f5f9', st: '#94a3b8', out: '拒绝判病 · 0 误报', desc: '<b>触发第 1 道硬门限（&lt;4h 断联跳过）：</b>虽然只戴早起 ' + curH + ' 小时挠了 ' + evCnt + ' 次，裸算高达 <b>' + rawRate + ' 次/h</b>，但因佩戴不足 4 小时，系统直接标灰跳过，<b>绝不报病、绝不进个人基线</b>！' }
          : curH < 16
          ? { tag: '🟡 数据不足 (4~16h)', col: '#a16207', bg: '#fefce8', st: '#eab308', out: '标黄降权 · 不污染基线', desc: '<b>触发第 2 道门限（4~16h 数据不足）：</b>当前佩戴 ' + curH + ' 小时（缺少夜间完整睡眠时段），热力图直接标黄提醒“数据不足”，训练/推理降权且<b>不写入个人基线</b>；同时夜间抓挠特征（最高权重 26.6%）为 0，不会把早起挠误判为皮肤病。' }
          : { tag: '🟢 完整绿天 (≥16h)', col: '#166534', bg: '#dcfce7', st: '#22c55e', out: '真实反映全天 → S0 正常', desc: '<b>达到完整绿天（≥16h，天然覆盖昼+夜）：</b>早起集中挠的 6 次被全天 ' + curH + ' 小时自然摊平，全天均值回到健康的 <b>' + rawRate + ' 次/h</b>（低于 0.65 次/h 健康群体基线），稳稳判为 <b>S0 正常</b>！' };

        // 24h timeline blocks (0..23h), wearing starts at 7:00 wrapping around 24h
        var blocks = '';
        for (var hr = 0; hr < 24; hr++) {
          var dist = (hr - 7 + 24) % 24;
          var worn = dist < curH;
          var isMorning = hr === 7 || hr === 8;
          var isNight = hr >= 22 || hr < 6;
          var x = 24 + hr * 16;
          var fill = worn ? (isMorning ? '#f59e0b' : isNight ? '#6366f1' : '#3b82f6') : '#e2e8f0';
          blocks += '<rect x="' + x + '" y="70" width="13" height="34" rx="2" fill="' + fill + '"/>';
          if (hr % 4 === 0) {
            blocks += '<text x="' + (x+6) + '" y="118" text-anchor="middle" font-size="9" fill="#64748b">' + hr + ':00</text>';
          }
        }
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 202" style="width:100%;height:auto;display:block">' +
          '<text x="24" y="24" font-size="12.5" font-weight="700" fill="#0f172a">24 小时佩戴分布（橙=早起集中挠6次 · 蓝=白天佩戴 · 紫=夜间佩戴 · 灰=未佩戴）</text>' +
          '<rect x="136" y="42" width="34" height="18" rx="4" fill="#fef3c7" stroke="#f59e0b"/>' +
          '<text x="153" y="54" text-anchor="middle" font-size="9" font-weight="700" fill="#b45309">早起挠</text>' +
          blocks +
          // Comparison boxes
          '<rect x="24" y="136" width="184" height="54" rx="8" fill="' + (rawDangerous?'#fef2f2':'#f0fdf4') + '" stroke="' + (rawDangerous?'#ef4444':'#22c55e') + '"/>' +
          '<text x="116" y="156" text-anchor="middle" font-size="11" fill="#475569">若裸算 次/h（无防护）</text>' +
          '<text x="116" y="178" text-anchor="middle" font-size="15" font-weight="800" fill="' + (rawDangerous?'#dc2626':'#15803d') + '">' + evCnt + '次 ÷ ' + curH + 'h = ' + rawRate + ' 次/h</text>' +
          '<text x="224" y="168" text-anchor="middle" font-size="16" fill="#64748b">→</text>' +
          '<rect x="240" y="136" width="166" height="54" rx="8" fill="#eff6ff" stroke="#3b82f6"/>' +
          '<text x="323" y="156" text-anchor="middle" font-size="11" fill="#1e40af" font-weight="700">佩戴覆盖率 wear_ratio</text>' +
          '<text x="323" y="178" text-anchor="middle" font-size="14" font-weight="800" fill="#1d4ed8">' + Math.round(curH/24*100) + '%（' + curH + '/24h）</text>' +
          // Right verdict box
          '<rect x="424" y="56" width="198" height="134" rx="12" fill="#fff" stroke="' + shield.st + '" stroke-width="2.2"/>' +
          '<text x="523" y="80" text-anchor="middle" font-size="11.5" fill="#475569" font-weight="700">我方 4 重防护结果</text>' +
          '<rect x="442" y="92" width="162" height="32" rx="7" fill="' + shield.bg + '"/>' +
          '<text x="523" y="113" text-anchor="middle" font-size="13.5" font-weight="800" fill="' + shield.col + '">' + shield.tag + '</text>' +
          '<text x="523" y="148" text-anchor="middle" font-size="12" font-weight="700" fill="' + shield.col + '">' + shield.out + '</text>' +
          '<text x="523" y="172" text-anchor="middle" font-size="10" fill="#64748b">＋ 夜间权重 + 3天平滑 + 2天防抖</text>' +
          '</svg>';
        noteEl.innerHTML = shield.desc + ' <b>关于双口径：</b>模型同时使用 <code>次/h</code>（端侧事件计数抗切窗误差、适配短时摘戴）与 <code>Whistle 24h 总秒数</code>（区分轻挠与猛挠），优势互补。';
      }
      render();
    },

    high_base_dog: function(){
      titleEl.textContent = '🐶 天生爱挠健康狗 vs 真皮肤病狗：算法怎么一眼分辨？';
      var MODES = {
        healthy_high: {
          title: '天生爱挠健康狗（如测试集金毛「巴利」：日均 0.80 次/h）',
          // 12 two-hour slots: 0,2,4 (night), 6,8,10,12,14,16,18,20 (day), 22 (night)
          slots: [0, 0, 1, 3, 2, 2, 1, 2, 3, 2, 1, 0],
          avgSec: 3.2,
          nightPct: 6,
          verdict: 'S0 正常',
          vCol: '#166534', vBg: '#dcfce7', vSt: '#22c55e',
          why: '夜间安静 + 轻挠短促 → 判 S0',
          note: '<b>为什么「巴利」0.80 次/h（高于 0.65 群体基线）却不被误报？</b>因为它的抓挠几乎全在<b>白天清醒时</b>顺手轻挠 2~4 秒，<b>半夜睡着后几乎不动（夜间占比仅 6%）</b>！AI 综合夜间权重（26.6%）+ 单次时长 + 个人基线，实测把巴利 92% 的健康天正确判为 <b>S0 正常</b>。'
        },
        real_sick: {
          title: '真皮肤病狗（如测试集「奥迪」：日均 2.24 次/h）',
          slots: [5, 4, 6, 4, 3, 4, 3, 5, 4, 5, 4, 6],
          avgSec: 16.5,
          nightPct: 40,
          verdict: 'S2 重度',
          vCol: '#991b1b', vBg: '#fee2e2', vSt: '#ef4444',
          why: '夜间/深睡高频 + 猛挠16s → 判 S2',
          note: '<b>真皮肤病狗的特征完全不同：</b>不仅总频率高，而且在<b>夜间/凌晨深睡时段（00:00~05:00）与静息态打断期间依然高频抓挠（夜间占比高达 40%）</b>，每次一挠就是 15~20 秒停不下来还成簇连抓（与“主人晚睡 22:30 狗狗还没睡”的偶发抓挠完全不同），AI 一眼锁定 <b>S2 重度（100% 检出）</b>！'
        },
        app_calib: {
          title: '极端爱挠健康特例（主人点 App「已检查皮肤正常 / 换毛期」后）',
          slots: [1, 2, 1, 3, 2, 2, 2, 3, 2, 2, 1, 1],
          avgSec: 4.5,
          nightPct: 22,
          verdict: 'S0 已校准',
          vCol: '#5b21b6', vBg: '#ede9fe', vSt: '#7c3aed',
          why: '高基线健康个体 · 仅恶化时提醒',
          note: '<b>极端特例怎么兜底？</b>如果真遇到极少数连晚上也爱挠的健康狗（如严重换毛期），App 首次温和提示 S1 时，主人只需点一下<b>「已检查皮肤正常 / 换毛期」</b>，系统立刻将其标记为<b>高基线健康个体</b>：自动调低群体基线权重、改以它自己的 30 天个人基线为主，只有相对平时继续恶化才再提醒，彻底零打扰！'
        }
      };
      function render(key){
        var m = MODES[key];
        var bars = '';
        for (var i = 0; i < 12; i++) {
          var v = m.slots[i];
          var isNight = i < 3 || i === 11;
          var x = 26 + i * 31;
          var h = Math.max(4, v * 16);
          var y = 138 - h;
          var col = isNight ? (v >= 3 ? '#ef4444' : '#6366f1') : (v >= 4 ? '#f59e0b' : '#38bdf8');
          bars += '<rect x="' + x + '" y="' + y + '" width="22" height="' + h + '" rx="3" fill="' + col + '"/>' +
            '<text x="' + (x+11) + '" y="154" text-anchor="middle" font-size="9" fill="' + (isNight?'#4338ca':'#64748b') + '" font-weight="' + (isNight?'700':'400') + '">' + (i*2) + 'h</text>';
        }
        var durW = Math.min(280, Math.round(m.avgSec * 14));
        stageEl.innerHTML =
          '<svg viewBox="0 0 640 210" style="width:100%;height:auto;display:block">' +
          '<text x="24" y="22" font-size="12.5" font-weight="700" fill="#0f172a">' + m.title + '</text>' +
          // Night shaded background bands
          '<rect x="22" y="34" width="96" height="106" rx="6" fill="rgba(99,102,241,0.10)"/>' +
          '<text x="70" y="48" text-anchor="middle" font-size="9.5" fill="#4338ca" font-weight="700">🌙 深夜睡眠</text>' +
          '<rect x="363" y="34" width="34" height="106" rx="6" fill="rgba(99,102,241,0.10)"/>' +
          '<text x="380" y="48" text-anchor="middle" font-size="9" fill="#4338ca" font-weight="700">🌙</text>' +
          '<text x="240" y="48" text-anchor="middle" font-size="9.5" fill="#64748b">☀️ 白天清醒活动时段</text>' +
          bars +
          // Single-scratch duration gauge
          '<text x="24" y="182" font-size="11" fill="#475569" font-weight="700">单次均时长：</text>' +
          '<rect x="104" y="170" width="290" height="16" rx="8" fill="#e2e8f0"/>' +
          '<rect x="104" y="170" width="' + durW + '" height="16" rx="8" fill="' + (m.avgSec>=10?'#ef4444':'#22c55e') + '"/>' +
          '<text x="' + (112 + durW) + '" y="182" font-size="11" font-weight="700" fill="' + (m.avgSec>=10?'#dc2626':'#15803d') + '">' + m.avgSec + ' 秒</text>' +
          // Right Verdict Card
          '<rect x="416" y="36" width="206" height="156" rx="12" fill="#fff" stroke="' + m.vSt + '" stroke-width="2.2"/>' +
          '<text x="519" y="58" text-anchor="middle" font-size="11.5" fill="#475569" font-weight="700">AI 综合判定结果</text>' +
          '<rect x="444" y="68" width="150" height="36" rx="8" fill="' + m.vBg + '"/>' +
          '<text x="519" y="92" text-anchor="middle" font-size="17" font-weight="800" fill="' + m.vCol + '">' + m.verdict + '</text>' +
          '<text x="519" y="124" text-anchor="middle" font-size="11" fill="#334155">🌙 夜间抓挠占比：<tspan font-weight="700" fill="' + (m.nightPct>=30?'#dc2626':'#15803d') + '">' + m.nightPct + '%</tspan></text>' +
          '<text x="519" y="144" text-anchor="middle" font-size="11" fill="#334155">⏱️ 单次平均时长：<tspan font-weight="700">' + m.avgSec + ' 秒</tspan></text>' +
          '<rect x="426" y="156" width="186" height="26" rx="6" fill="#f8fafc"/>' +
          '<text x="519" y="173" text-anchor="middle" font-size="10.2" font-weight="700" fill="' + m.vCol + '">' + m.why + '</text>' +
          '</svg>';
        noteEl.innerHTML = m.note;
      }
      makeBtnGroup([
        { label: '🐶 天生爱挠健康狗 (巴利)', val: 'healthy_high' },
        { label: '🔴 真皮肤病狗 (奥迪)', val: 'real_sick' },
        { label: '✨ 特例 + App 1键校准', val: 'app_calib' }
      ], 'healthy_high', render);
      render('healthy_high');
    }
  };

  var tabOrigBtn = document.getElementById('dtab-orig');
  var tabDemoBtn = document.getElementById('dtab-demo');
  var origWrap = document.getElementById('dmodal-orig-wrap');
  var demoWrap = document.getElementById('dmodal-demo-wrap');
  var origStage = document.getElementById('dmodal-orig-stage');
  var origNote = document.getElementById('dmodal-orig-note');

  function setDiagTab(mode){
    var isOrig = mode === 'orig';
    tabOrigBtn.classList.toggle('active', isOrig);
    tabDemoBtn.classList.toggle('active', !isOrig);
    origWrap.style.display = isOrig ? 'block' : 'none';
    demoWrap.style.display = isOrig ? 'none' : 'block';
  }
  tabOrigBtn.onclick = function(){ setDiagTab('orig'); };
  tabDemoBtn.onclick = function(){ setDiagTab('demo'); };

  function setOrigZoom(pct){
    var svgEl = origStage.querySelector('svg');
    if (svgEl) {
      svgEl.style.width = pct + '%';
      svgEl.style.minWidth = pct > 100 ? (pct * 10) + 'px' : '';
    }
    Array.from(document.querySelectorAll('[data-ozoom]')).forEach(function(b){
      b.classList.toggle('active', b.getAttribute('data-ozoom') === String(pct));
    });
  }
  Array.from(document.querySelectorAll('[data-ozoom]')).forEach(function(b){
    b.addEventListener('click', function(){ setOrigZoom(parseInt(b.getAttribute('data-ozoom'), 10) || 100); });
  });

  function openDiagByKey(key, sourceCard){
    var card = sourceCard || document.querySelector('.diag-card[data-diag="' + key + '"]');
    origStage.innerHTML = '';
    var cardTitle = '图解交互';
    var captionTxt = '';
    var hasOrig = false;
    if (card) {
      var svg = card.querySelector('svg');
      var liveBox = card.querySelector('.live-sim-box');
      if (svg) {
        var cloned = svg.cloneNode(true);
        cloned.removeAttribute('height');
        cloned.style.width = '100%';
        cloned.style.height = 'auto';
        cloned.style.maxHeight = 'none';
        cloned.style.display = 'block';
        origStage.appendChild(cloned);
        hasOrig = true;
      } else if (liveBox) {
        var clonedBox = liveBox.cloneNode(true);
        clonedBox.removeAttribute('id');
        origStage.appendChild(clonedBox);
        hasOrig = true;
      }
      setOrigZoom(100);
      var headSpan = card.querySelector('.diag-head > span, .faq-title > span');
      if (headSpan) cardTitle = headSpan.textContent.trim();
      var divs = Array.from(card.children).filter(function(el){
        return el.tagName === 'DIV'
          && !el.classList.contains('diag-head')
          && !el.classList.contains('faq-title')
          && !el.classList.contains('live-sim-box')
          && !el.classList.contains('faq-stage');
      });
      captionTxt = divs.map(function(el){ return el.textContent.trim(); }).filter(Boolean).join(' ');
    }
    var fn = DEMOS[key];
    var titleEl = document.getElementById('dmodal-title');
    var subEl = document.getElementById('dmodal-sub');
    if (titleEl) titleEl.textContent = cardTitle;
    if (subEl) subEl.textContent = fn ? '默认打开「互动动态演示」，也可随时切到「静态图放大」' : '';
    if (origNote) {
      origNote.textContent = captionTxt;
      origNote.style.display = captionTxt ? '' : 'none';
    }
    if (tabOrigBtn) tabOrigBtn.style.display = hasOrig ? '' : 'none';
    if (fn) {
      tabDemoBtn.style.display = '';
      stageEl.innerHTML = '';
      ctrlEl.innerHTML = '';
      fn();
    } else {
      tabDemoBtn.style.display = 'none';
    }
    // 有互动演示时默认直接进「互动动态演示」，用户点卡片立刻能拖动/切换；也可随时切回静态图
    setDiagTab(fn ? 'demo' : 'orig');
    modal.classList.add('open');
  }

  Array.from(document.querySelectorAll('.diag-card[data-diag]')).forEach(function(card){
    card.addEventListener('click', function(){
      openDiagByKey(card.getAttribute('data-diag'), card);
    });
  });
  Array.from(document.querySelectorAll('.term-pop[data-diag], .term-chip[data-diag]')).forEach(function(el){
    el.addEventListener('click', function(e){
      e.stopPropagation();
      openDiagByKey(el.getAttribute('data-diag'), null);
    });
  });

  // 3. Heatmap Cell Click -> Day Evidence Modal (Vet Assessment + Skin Photos + Behavior)
  var CELL_DATA = ${cellPayloadJson};
  var cModal = document.createElement('div');
  cModal.className = 'dmodal-backdrop';
  cModal.id = 'cell-modal';
  cModal.innerHTML =
    '<div class="dmodal" style="max-width:820px">' +
      '<div class="dmodal-head">' +
        '<div id="cmodal-title" class="dmodal-title">📋 当日评测证据卡</div>' +
        '<button id="cmodal-close" class="dmodal-close" title="关闭 (ESC)">&times;</button>' +
      '</div>' +
      '<div id="cmodal-body" class="dmodal-body"></div>' +
    '</div>';
  document.body.appendChild(cModal);

  var pZoom = document.createElement('div');
  pZoom.className = 'pzoom-backdrop';
  pZoom.id = 'photo-zoom';
  pZoom.innerHTML = '<img id="pzoom-img" src="" alt="皮肤实拍原图" />';
  document.body.appendChild(pZoom);

  function closeCellModal(){ cModal.classList.remove('open'); }
  function closePhotoZoom(){ pZoom.classList.remove('open'); }
  document.getElementById('cmodal-close').onclick = closeCellModal;
  cModal.onclick = function(e){ if (e.target === cModal) closeCellModal(); };
  pZoom.onclick = closePhotoZoom;
  document.addEventListener('keydown', function(e){
    if (e.key === 'Escape') {
      if (pZoom.classList.contains('open')) closePhotoZoom();
      else closeCellModal();
    }
  });

  function tierPill(t){
    if (!t) return '<span class="tag tag-gray">暂无</span>';
    var map = { S0: ['tag-green','S0 正常'], S1: ['tag-orange','S1 轻度'], S2: ['tag-red','S2 重度'] };
    var hit = map[t];
    return hit ? '<span class="tag ' + hit[0] + '" style="font-size:13px;padding:3px 10px">' + hit[1] + '</span>' : '<span class="tag tag-gray">' + t + '</span>';
  }
  function escHtml(s){
    return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function openDayEvidence(dog, dt){
    var info = CELL_DATA[dog + '::' + dt] || null;
    document.getElementById('cmodal-title').textContent = '📋 当日评测证据卡 · ' + dog + ' · ' + dt;
    var bodyEl = document.getElementById('cmodal-body');
    var behHtml = info
      ? '<div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-bottom:12px">' +
          '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px"><div class="muted" style="font-size:11px">有效佩戴</div><div style="font-size:16px;font-weight:700;color:#0f172a">' + info.w + ' h</div></div>' +
          '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px"><div class="muted" style="font-size:11px">抓挠次数</div><div style="font-size:16px;font-weight:700;color:#0f172a">' + info.n + ' 次</div></div>' +
          '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px"><div class="muted" style="font-size:11px">抓挠频率</div><div style="font-size:16px;font-weight:700;color:#1677ff">' + info.r + ' 次/h</div></div>' +
          '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px"><div class="muted" style="font-size:11px">Whistle 总秒数</div><div style="font-size:16px;font-weight:700;color:#b45309">' + info.s + ' 秒/天</div></div>' +
        '</div>' +
        (info.c && info.c.length ? '<div style="background:#ecfeff;border:1px solid #a5f3fc;border-radius:7px;padding:7px 10px;margin-bottom:12px;font-size:12px;color:#155e75"><b>💊 当日护理/治疗记录：</b>' + info.c.map(escHtml).join('；') + '</div>' : '')
      : '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;margin-bottom:12px;font-size:12px;color:#64748b">当天无项圈佩戴数据（未佩戴或全天断联），以下仍为您检索当天的实拍照片与兽医记录：</div>';

    bodyEl.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:9px;padding:10px 14px;margin-bottom:12px">' +
        '<div><span class="muted" style="font-size:12px">🤖 AI 项圈预测：</span>' + tierPill(info ? info.t : null) + '</div>' +
        '<div id="ev-vet-head"><span class="muted" style="font-size:12px">🩺 正在加载兽医实拍评估...</span></div>' +
      '</div>' +
      behHtml +
      '<div id="ev-detail-box" style="min-height:90px;display:flex;align-items:center;justify-content:center;color:#64748b;font-size:12.5px">⏳ 正在拉取当日皮肤实拍照片与兽医评语...</div>';
    cModal.classList.add('open');

    var url = '/api/v1/skin/suite/reports-evidence?dog=' + encodeURIComponent(dog) + '&date=' + encodeURIComponent(dt);
    fetch(url).then(function(r){ return r.json(); }).then(function(res){
      var d = (res && res.data) || res || {};
      var vetHead = document.getElementById('ev-vet-head');
      var detBox = document.getElementById('ev-detail-box');
      if (!vetHead || !detBox) return;
      var vg = d.vet_grade;
      var mt = d.match_type === 'exact' ? '当日实拍' : d.match_type === 'nearby' ? ('±1天邻近实拍 ' + (d.matched_date || '')) : '当日无实拍记录';
      var matchBadge = '';
      if (vg && info && (info.t === 'S0' || info.t === 'S1' || info.t === 'S2')) {
        matchBadge = info.t === vg
          ? ' <span class="tag tag-green" style="margin-left:4px">✅ 与兽医一致</span>'
          : ' <span class="tag tag-red" style="margin-left:4px">❌ 与兽医有偏差</span>';
      }
      vetHead.innerHTML = '<span class="muted" style="font-size:12px">🩺 兽医看照片评定（' + escHtml(mt) + '）：</span>' + tierPill(vg) + matchBadge;

      var htmlParts = [];
      var ratings = d.ratings || [];
      if (ratings.length > 0) {
        htmlParts.push('<div style="margin-bottom:12px"><div style="font-weight:700;font-size:12.5px;color:#0f172a;margin-bottom:6px">🩺 兽医评估明细（共 ' + ratings.length + ' 条）</div>');
        ratings.forEach(function(rt){
          htmlParts.push(
            '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:7px;padding:7px 10px;margin-bottom:6px;font-size:12px">' +
              '<b>' + escHtml(rt.rater || '兽医') + '</b> 评定：' + tierPill(rt.grade) +
              (rt.note ? '<div style="margin-top:4px;color:#334155">📝 备注：' + escHtml(rt.note) + '</div>' : '') +
            '</div>'
          );
        });
        htmlParts.push('</div>');
      } else {
        htmlParts.push('<div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:7px;padding:9px 12px;margin-bottom:12px;font-size:12px;color:#64748b">该日期（含 ±1 天）暂无兽医看图评级记录。</div>');
      }

      var photos = d.photos || [];
      if (photos.length > 0) {
        htmlParts.push('<div style="font-weight:700;font-size:12.5px;color:#0f172a">📷 皮肤实拍照片（' + escHtml(d.matched_date || dt) + ' · 共 ' + photos.length + ' 张 · 点击照片可放大原图）</div>');
        htmlParts.push('<div class="ev-photo-grid">');
        photos.forEach(function(ph){
          htmlParts.push(
            '<div class="ev-photo-card' + (ph.is_evidence ? ' is-ev' : '') + '" data-full="' + escHtml(ph.full_url) + '" title="' + escHtml(ph.filename) + '">' +
              '<img src="' + escHtml(ph.thumb_url) + '" loading="lazy" alt="' + escHtml(ph.filename) + '" />' +
              (ph.is_evidence ? '<span class="ev-photo-badge">⭐ 兽医依据图</span>' : '') +
            '</div>'
          );
        });
        htmlParts.push('</div>');
      } else {
        htmlParts.push('<div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:7px;padding:9px 12px;font-size:12px;color:#64748b">📷 该日期（含 ±1 天）素材库中暂无该狗的皮肤实拍照片。</div>');
      }
      detBox.style.display = 'block';
      detBox.innerHTML = htmlParts.join('');
      Array.from(detBox.querySelectorAll('.ev-photo-card[data-full]')).forEach(function(el){
        el.addEventListener('click', function(){
          document.getElementById('pzoom-img').setAttribute('src', el.getAttribute('data-full'));
          pZoom.classList.add('open');
        });
      });
    }).catch(function(){
      var detBox = document.getElementById('ev-detail-box');
      if (detBox) detBox.innerHTML = '<div style="color:#dc2626;font-size:12px">⚠️ 无法连接服务端加载照片（若为离线本地打开的 HTML 文件，请在局域网在线链接中查看实拍照片）。</div>';
    });
  }

  // 4. Full-timeline drag-to-scroll, synced scroll, auto-scroll to latest, & quick jumps
  var heatWraps = Array.from(document.querySelectorAll('.heat-sync'));
  var syncing = false;
  var lastDragAt = 0;
  function scrollAllTo(left){
    syncing = true;
    heatWraps.forEach(function(w){
      w.scrollLeft = left;
    });
    requestAnimationFrame(function(){ syncing = false; });
  }
  heatWraps.forEach(function(w){
    w.scrollLeft = w.scrollWidth;
    w.addEventListener('scroll', function(){
      if (syncing) return;
      syncing = true;
      var sl = w.scrollLeft;
      heatWraps.forEach(function(other){ if (other !== w) other.scrollLeft = sl; });
      requestAnimationFrame(function(){ syncing = false; });
    });
    var down = false, startX = 0, startSL = 0, moved = false;
    w.addEventListener('mousedown', function(e){
      if (e.button !== 0) return;
      down = true; moved = false; startX = e.pageX; startSL = w.scrollLeft;
      w.classList.add('dragging');
    });
    window.addEventListener('mousemove', function(e){
      if (!down) return;
      var dx = e.pageX - startX;
      if (Math.abs(dx) > 6) moved = true;
      if (moved) {
        w.scrollLeft = startSL - dx;
        lastDragAt = Date.now();
      }
    });
    window.addEventListener('mouseup', function(){
      if (!down) return;
      down = false;
      w.classList.remove('dragging');
      if (moved) lastDragAt = Date.now();
    });
  });

  function setJumpActive(activeEl){
    Array.from(document.querySelectorAll('.hjump-btn')).forEach(function(b){ b.classList.remove('primary'); });
    if (activeEl) activeEl.classList.add('primary');
  }
  function jumpToSelector(sel){
    var firstWrap = heatWraps[0];
    if (!firstWrap) return;
    var th = firstWrap.querySelector(sel);
    if (!th) return;
    var wrapRect = firstWrap.getBoundingClientRect();
    var thRect = th.getBoundingClientRect();
    var targetLeft = Math.max(0, firstWrap.scrollLeft + (thRect.left - wrapRect.left) - 205);
    scrollAllTo(targetLeft);
  }
  Array.from(document.querySelectorAll('[data-jump-ym]')).forEach(function(btn){
    btn.addEventListener('click', function(){
      setJumpActive(btn);
      jumpToSelector('th[data-hym="' + btn.getAttribute('data-jump-ym') + '"]');
    });
  });
  Array.from(document.querySelectorAll('[data-jump-end]')).forEach(function(btn){
    btn.addEventListener('click', function(){
      setJumpActive(btn);
      if (heatWraps[0]) scrollAllTo(heatWraps[0].scrollWidth);
    });
  });
  Array.from(document.querySelectorAll('[data-jump-dt]')).forEach(function(el){
    el.addEventListener('click', function(){
      jumpToSelector('th[data-hdt="' + el.getAttribute('data-jump-dt') + '"]');
    });
  });

  Array.from(document.querySelectorAll('.hcell-click')).forEach(function(cell){
    cell.addEventListener('click', function(){
      if (Date.now() - lastDragAt < 200) return;
      var dog = cell.getAttribute('data-cdog');
      var dt = cell.getAttribute('data-cdate');
      if (dog && dt) openDayEvidence(dog, dt);
    });
  });
  // Accurate sidebar navigation: opens collapsed <details>, scrolls cleanly, and syncs active state
  var tocToggleBtn = document.getElementById('toc-toggle-all');
  if (tocToggleBtn) {
    tocToggleBtn.addEventListener('click', function(){
      var grps = Array.from(document.querySelectorAll('.toc details.toc-grp'));
      var anyClosed = grps.some(function(g){ return !g.open; });
      grps.forEach(function(g){ g.open = anyClosed; });
      tocToggleBtn.textContent = anyClosed ? '收起子目' : '展开子目';
    });
  }
  document.querySelectorAll('.toc details.toc-grp > summary[data-jump]').forEach(function(sum){
    sum.addEventListener('click', function(){
      var sel = sum.getAttribute('data-jump');
      var target = sel ? document.querySelector(sel) : null;
      if (!target) return;
      if (target.tagName === 'DETAILS') target.open = true;
      requestAnimationFrame(function(){
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  });
  var navLinks = Array.from(document.querySelectorAll('nav a[href^="#"]'));
  navLinks.forEach(function(a){
    a.addEventListener('click', function(e){
      var id = (a.getAttribute('href') || '').slice(1);
      var target = id ? document.getElementById(id) : null;
      if (!target) return;
      e.preventDefault();
      if (target.tagName === 'DETAILS') target.open = true;
      var parentDet = target.closest && target.closest('details');
      if (parentDet) parentDet.open = true;
      navLinks.forEach(function(x){ x.classList.toggle('active', x === a); });
      requestAnimationFrame(function(){
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  });
  function updateTocActive(){
    var thresh = Math.min(260, Math.round((window.innerHeight || 800) * 0.35));
    var best = null;
    for (var i = 0; i < navLinks.length; i++) {
      var id = (navLinks[i].getAttribute('href') || '').slice(1);
      var el = id ? document.getElementById(id) : null;
      if (!el || el.offsetParent === null) continue;
      if (el.getBoundingClientRect().top <= thresh) best = navLinks[i];
    }
    if (!best) best = navLinks[0];
    navLinks.forEach(function(x){ x.classList.toggle('active', x === best); });
    document.querySelectorAll('.toc details.toc-grp').forEach(function(g){
      g.classList.toggle('has-active', !!(best && g.contains(best)));
    });
  }
  window.addEventListener('scroll', updateTocActive, { passive: true });
  updateTocActive();
  // Real step-by-step live simulations for FAQ Q1-Q5 + Lifecycle (click any step inline to switch immediately; hover pauses auto-play!)
  (function initLiveSims(){
    function runLoop(elId, steps, intervalMs){
      var el = document.getElementById(elId);
      if (!el) return;
      var idx = 0, hoverPaused = false, manualPaused = true;
      function draw(){
        var ctrlBar = '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">'
          + '<span style="font-size:12px;color:#2563eb;font-weight:600">' + (manualPaused ? '👆 可直接点下方任意步骤切换，或点右侧播放动图演示' : '▶ 动态演示播放中（点任意步骤可定格细看）') + '</span>'
          + '<button type="button" data-toggle-play="1" style="padding:3px 11px;border-radius:6px;border:1px solid ' + (manualPaused ? '#2563eb' : '#cbd5e1') + ';background:' + (manualPaused ? '#2563eb' : 'rgba(148,163,184,0.16)') + ';color:' + (manualPaused ? '#fff' : 'inherit') + ';font-size:12px;font-weight:700;cursor:pointer">'
          + (manualPaused ? '▶ 播放动图' : '⏸ 暂停播放') + '</button></div>';
        el.innerHTML = ctrlBar + steps[idx]();
      }
      draw();
      el.addEventListener('mouseenter', function(){ hoverPaused = true; });
      el.addEventListener('mouseleave', function(){ hoverPaused = false; });
      el.addEventListener('click', function(e){
        // 点在动图区域内一律不误触弹窗（只有点卡片标题或右上角「放大/互动」才弹窗）
        e.stopPropagation();
        var tog = e.target && e.target.closest ? e.target.closest('[data-toggle-play]') : null;
        if (tog) {
          manualPaused = !manualPaused;
          draw();
          return;
        }
        var btn = e.target && e.target.closest ? e.target.closest('[data-step]') : null;
        if (btn) {
          var nextIdx = Number(btn.getAttribute('data-step'));
          if (!isNaN(nextIdx) && nextIdx >= 0 && nextIdx < steps.length) {
            idx = nextIdx;
            manualPaused = true;
            draw();
          }
        }
      });
      setInterval(function(){
        if (hoverPaused || manualPaused) return;
        idx = (idx + 1) % steps.length;
        draw();
      }, intervalMs);
    }

    // Q1: 进出 S2 + 00:00 日结刷新（点击任意天直接切）
    var q1Days = [
      { d:'第1天', rate:0.3, tier:'S0', bg:'#22c55e', msg:'第1天 00:00 日结：抓挠很少 (0.3次/h) → 🟢 S0 正常' },
      { d:'第2天', rate:2.1, tier:'S2', bg:'#ef4444', msg:'第2天 00:00 日结：突发猛挠 (2.1次/h + 夜间痒醒) → 🔴 直接跳 S2 预警！' },
      { d:'第3天', rate:1.9, tier:'S2', bg:'#ef4444', msg:'第3天 00:00 日结：持续高频抓挠 → 🔴 维持 S2（建议就医/药浴）' },
      { d:'第4天', rate:0.9, tier:'S1', bg:'#f59e0b', msg:'第4天 00:00 日结：药浴起效明显回落 → 🟡 先降档 S1（好转中）' },
      { d:'第5天', rate:0.4, tier:'S0', bg:'#22c55e', msg:'第5天 00:00 日结：连续稳住回落到正常 → 🟢 平稳回到 S0 康复' }
    ];
    runLoop('live-faq-q1', q1Days.map(function(_, step){
      return function(){
        var cols = q1Days.map(function(x, i){
          var active = i === step, shown = i <= step;
          var h = shown ? Math.max(10, Math.round(x.rate / 2.3 * 54)) : 10;
          return '<div class="sim-col" data-step="'+i+'" title="点击查看'+x.d+'" style="cursor:pointer;opacity:'+(shown?1:0.45)+'">'
            + '<div style="font-size:11.5px;font-weight:700;color:'+(active?x.bg:'#64748b')+'">'+x.rate+'次/h</div>'
            + '<div class="sim-bar" style="height:'+h+'px;background:'+(shown?x.bg:'#94a3b8')+';'+(active?'box-shadow:0 0 0 2px #fff,0 0 0 4px '+x.bg:'')+'"></div>'
            + '<div style="font-size:12px;font-weight:'+(active?800:600)+'">'+x.d+' <span style="color:'+x.bg+'">'+x.tier+'</span></div>'
            + '</div>';
        }).join('');
        return '<div class="sim-bar-row">'+cols+'</div><div class="sim-caption"><span>'+q1Days[step].msg+'</span><span style="font-size:11.5px;opacity:0.8">⏰ 每晚 00:00 刷新 · 点柱子可切天</span></div>';
      };
    }), 1800);

    // Q2: 偏离基线 -> 进入 S2 耗时天数（点击任意天直接切）
    var q2Days = [
      { d:'第1天', r:0.35, dev:0, t:'S0', c:'#22c55e', msg:'正常贴近基线（0.35 次/h），未偏离' },
      { d:'第2天', r:0.65, dev:1, t:'S1', c:'#f59e0b', msg:'⚡ 首次偏离基线（超过 1.6 倍）！开始计时：第 1 天' },
      { d:'第3天', r:0.85, dev:2, t:'S1', c:'#f59e0b', msg:'持续偏离爬坡中… 已连续偏离 2 天' },
      { d:'第4天', r:1.15, dev:3, t:'S1', c:'#f59e0b', msg:'继续恶化中… 已连续偏离 3 天' },
      { d:'第5天', r:1.75, dev:4, t:'S2', c:'#ef4444', msg:'🚨 正式进入 S2！算法直接输出：偏离 → S2 耗时 = 4 天' }
    ];
    runLoop('live-faq-q2', q2Days.map(function(_, step){
      return function(){
        var cur = q2Days[step];
        var cols = q2Days.map(function(x, i){
          var shown = i <= step, active = i === step;
          var h = shown ? Math.max(10, Math.round(x.r / 2.0 * 54)) : 10;
          return '<div class="sim-col" data-step="'+i+'" title="点击查看'+x.d+'" style="cursor:pointer;opacity:'+(shown?1:0.45)+'">'
            + '<div style="font-size:11.5px;font-weight:700;color:'+(active?x.c:'#64748b')+'">'+(x.dev?'偏离D'+x.dev:'正常')+'</div>'
            + '<div class="sim-bar" style="height:'+h+'px;background:'+(shown?x.c:'#94a3b8')+';'+(active?'box-shadow:0 0 0 2px #fff,0 0 0 4px '+x.c:'')+'"></div>'
            + '<div style="font-size:12px;font-weight:'+(active?800:600)+'">'+x.d+' ('+x.t+')</div>'
            + '</div>';
        }).join('');
        return '<div class="sim-bar-row">'+cols+'</div><div class="sim-caption"><span>'+cur.msg+'</span><span class="sim-pill" style="background:'+(cur.t==='S2'?'#ef4444':'#f59e0b')+';color:#fff">'+(cur.dev?('已偏离 '+cur.dev+' 天'):'正常基线')+'</span></div>';
      };
    }), 1700);

    // Q3: 行业基线 -> 个人基线 + 巴利 vs 奥迪对照（带可点击步骤标签）
    var q3Tabs = ['① 第1天行业标准', '② 7天平滑融合', '③ 爱挠健康狗 vs 病狗'];
    function q3Nav(step){
      return '<div style="display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap">'
        + q3Tabs.map(function(lbl, i){
          var on = i === step;
          return '<button type="button" data-step="'+i+'" style="flex:1;min-width:120px;padding:5px 8px;border-radius:7px;border:none;cursor:pointer;font-size:12px;font-weight:'+(on?800:600)+';background:'+(on?'#2563eb':'rgba(148,163,184,0.16)')+';color:'+(on?'#fff':'inherit')+'">'+lbl+'</button>';
        }).join('') + '</div>';
    }
    var q3Frames = [
      function(){
        return q3Nav(0) + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">'
          + '<div style="padding:10px 12px;border-radius:8px;background:rgba(14,165,233,0.12);border:1.5px solid #0ea5e9">'
          + '<div style="font-size:13px;font-weight:800;color:#0284c7">📅 刚佩戴（第 1 天）</div>'
          + '<div style="margin:6px 0;height:12px;border-radius:6px;background:#e2e8f0;overflow:hidden"><div style="width:100%;height:100%;background:#0ea5e9"></div></div>'
          + '<div style="font-size:12px"><b>100% 行业健康标准（约 ≤15次/天）</b> → 新狗首日就能出结果</div></div>'
          + '<div style="padding:10px 12px;border-radius:8px;background:rgba(148,163,184,0.1);border:1px dashed #94a3b8;opacity:0.7">'
          + '<div style="font-size:13px;font-weight:700">📅 戴满 7 天后</div>'
          + '<div style="margin:6px 0;height:12px;border-radius:6px;background:#e2e8f0"></div>'
          + '<div style="font-size:12px">等待积累个人习惯…</div></div></div>';
      },
      function(){
        return q3Nav(1) + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">'
          + '<div style="padding:10px 12px;border-radius:8px;background:rgba(139,92,246,0.12);border:1.5px solid #8b5cf6">'
          + '<div style="font-size:13px;font-weight:800;color:#7c3aed">📅 第 1~6 天平滑融合</div>'
          + '<div style="margin:6px 0;height:12px;border-radius:6px;background:#e2e8f0;overflow:hidden;display:flex"><div style="width:40%;background:#0ea5e9"></div><div style="width:60%;background:#8b5cf6"></div></div>'
          + '<div style="font-size:12px">逐步融入狗狗自己的抓挠习惯，自动剔除前 2 天戴项圈乱挠</div></div>'
          + '<div style="padding:10px 12px;border-radius:8px;background:rgba(34,197,94,0.12);border:1.5px solid #22c55e">'
          + '<div style="font-size:13px;font-weight:800;color:#16a34a">📅 满 7 天后（双尺并行）</div>'
          + '<div style="margin:6px 0;height:12px;border-radius:6px;background:#e2e8f0;overflow:hidden;display:flex"><div style="width:80%;background:#22c55e"></div><div style="width:20%;background:#0ea5e9"></div></div>'
          + '<div style="font-size:12px">以<b>近 30 天个人习惯</b>为主 + 行业底线防病狗洗白</div></div></div>';
      },
      function(){
        return q3Nav(2) + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">'
          + '<div style="padding:10px 12px;border-radius:8px;background:rgba(34,197,94,0.12);border:1.5px solid #22c55e">'
          + '<div style="font-size:13px;font-weight:800;color:#16a34a">🐕 天生爱挠健康狗（如巴利 0.80 次/h）</div>'
          + '<div style="font-size:12.5px;margin-top:4px">白天轻挠几下 · <b>晚上几乎 0 挠、睡得香</b> → <b style="color:#16a34a">✅ 判 S0 正常（不误报）</b></div></div>'
          + '<div style="padding:10px 12px;border-radius:8px;background:rgba(239,68,68,0.12);border:1.5px solid #ef4444">'
          + '<div style="font-size:13px;font-weight:800;color:#dc2626">🐕 真皮肤病狗（如奥迪 2.24 次/h）</div>'
          + '<div style="font-size:12.5px;margin-top:4px"><b>半夜频频痒醒猛挠 + 单次 15s+</b> → <b style="color:#dc2626">🚨 稳判 S2 重度（100% 检出）</b></div></div></div>';
      }
    ];
    runLoop('live-faq-q3', q3Frames, 2600);

    // Q4: 打断睡眠次数实时计数演示（点击任意时段直接切）
    var q4Steps = [
      { t:'23:10', state:'清醒玩耍', hit:false, cnt:0, msg:'23:10 陪熬夜的主人玩耍时挠了一下（前 2 分钟在活动）→ 不算打断睡眠 (+0)' },
      { t:'01:20', state:'静睡 45 分钟后突然抓挠', hit:true, cnt:1, msg:'01:20 连续静睡 45 分钟后突然痒醒抓挠 → 🚨 打断睡眠 +1（累计 1 次）' },
      { t:'03:45', state:'静睡 38 分钟后突然抓挠', hit:true, cnt:2, msg:'03:45 凌晨深睡 38 分钟后再次痒醒 → 🚨 打断睡眠 +1（累计 2 次）' },
      { t:'14:15', state:'白天午睡 25 分钟后痒醒', hit:true, cnt:3, msg:'14:15 下午午睡 25 分钟后突然抓挠 → 🚨 打断睡眠 +1（累计 3 次，直接输出给 App！）' }
    ];
    runLoop('live-faq-q4', q4Steps.map(function(_, step){
      return function(){
        var cur = q4Steps[step];
        var pills = q4Steps.map(function(x, i){
          var active = i === step, passed = i <= step;
          var bg = !passed ? 'rgba(148,163,184,0.12)' : (x.hit ? 'rgba(239,68,68,0.18)' : 'rgba(148,163,184,0.22)');
          var bd = active ? (x.hit ? '#ef4444' : '#64748b') : 'rgba(148,163,184,0.25)';
          return '<div data-step="'+i+'" title="点击查看 '+x.t+'" style="cursor:pointer;flex:1;padding:8px 10px;border-radius:8px;background:'+bg+';border:2px solid '+bd+';opacity:'+(passed?1:0.5)+';text-align:center">'
            + '<div style="font-size:12px;font-weight:800">'+x.t+'</div>'
            + '<div style="font-size:11.5px;margin:2px 0">'+x.state+'</div>'
            + '<div style="font-size:12px;font-weight:800;color:'+(x.hit?'#ef4444':'#64748b')+'">'+(x.hit?'🚨 计 +1 次':'⚪ 不计入 (+0)')+'</div>'
            + '</div>';
        }).join('');
        return '<div style="display:flex;gap:8px;flex-wrap:wrap">'+pills+'</div>'
          + '<div class="sim-caption"><span>'+cur.msg+'</span><span class="sim-pill" style="background:#7c3aed;color:#fff">📤 直接输出：打断 '+cur.cnt+' 次</span></div>';
      };
    }), 1900);

    // Q5: 早起佩戴时长 2h -> 8h -> 18h（点击直接切换时长）
    var q5Steps = [
      { h:2, pct:12, clr:'#64748b', badge:'🛡️ 自动跳过 · 0 误报', msg:'只戴早起 2 小时（集中挠 4 次）：佩戴不足 4 小时，系统直接标红跳过，绝不误报！' },
      { h:8, pct:45, clr:'#f59e0b', badge:'⚠️ 数据不足 · 降权不入基线', msg:'戴了 8 小时：标黄降权提醒，且不会污染狗狗的个人正常基线。' },
      { h:18, pct:92, clr:'#22c55e', badge:'✅ 完整昼夜 · 准确评估', msg:'戴满 18 小时：天然覆盖白天 + 夜间，早起小高峰被摊平，准确输出健康评级！' }
    ];
    runLoop('live-faq-q5', q5Steps.map(function(_, step){
      return function(){
        var cur = q5Steps[step];
        var btns = q5Steps.map(function(x, i){
          var on = i === step;
          return '<button type="button" data-step="'+i+'" style="padding:4px 10px;border-radius:6px;border:none;cursor:pointer;font-size:12px;font-weight:'+(on?800:600)+';background:'+(on?x.clr:'rgba(148,163,184,0.18)')+';color:'+(on?'#fff':'inherit')+'">佩戴 '+x.h+' 小时</button>';
        }).join('');
        return '<div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;align-items:center">'+btns+'<span class="sim-pill" style="margin-left:auto;background:'+cur.clr+';color:#fff">'+cur.badge+'</span></div>'
          + '<div style="height:16px;border-radius:8px;background:rgba(148,163,184,0.22);overflow:hidden"><div style="width:'+cur.pct+'%;height:100%;background:'+cur.clr+';transition:width .35s"></div></div>'
          + '<div class="sim-caption"><span>'+cur.msg+'</span></div>';
      };
    }), 2200);

    // Lifecycle (#algo-lifecycle): 点击任意天数按钮直接切换！
    var lcSteps = [
      { day:'第 1 天', tag:'冷启动', pop:100, self:0, tier:'🟢 S0 正常', clr:'#0ea5e9', msg:'刚戴上项圈无历史：100% 用行业健康标准兜底，首日即出结果，无空窗期。' },
      { day:'第 2 天', tag:'适应期保护', pop:80, self:20, tier:'🛡️ 过滤适应期乱挠', clr:'#f59e0b', msg:'刚戴项圈不习惯乱挠？系统标记适应期波动，满 5 天自动剔除，不污染基线。' },
      { day:'第 4 天', tag:'平滑过渡', pop:33, self:67, tier:'🟢 S0 正常', clr:'#8b5cf6', msg:'逐渐记住狗狗自己的习惯（个人 67% + 行业 33%），越来越贴合个体。' },
      { day:'第 7 天+', tag:'双尺并行', pop:20, self:80, tier:'✅ 精准稳定期', clr:'#22c55e', msg:'正式切入「近 30 天个人习惯 + 行业底线」双尺并行：既抓突发恶化，也防病狗洗白。' },
      { day:'第 14 天', tag:'异常预警', pop:20, self:80, tier:'🔴 S2 预警', clr:'#ef4444', msg:'某天抓挠突增 + 半夜痒醒打断睡眠 → 2 天防抖确认后精准亮红灯 S2！' }
    ];
    runLoop('live-lifecycle', lcSteps.map(function(_, step){
      return function(){
        var cur = lcSteps[step];
        var tabs = lcSteps.map(function(x, i){
          var on = i === step;
          return '<button type="button" data-step="'+i+'" style="flex:1;min-width:110px;padding:7px 8px;border-radius:7px;border:none;cursor:pointer;text-align:center;font-size:12.5px;font-weight:'+(on?800:600)+';background:'+(on?x.clr:'rgba(148,163,184,0.16)')+';color:'+(on?'#fff':'inherit')+'">'+x.day+' · '+x.tag+'</button>';
        }).join('');
        return '<div style="display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap">'+tabs+'</div>'
          + '<div style="display:flex;align-items:center;gap:12px;margin-bottom:6px">'
          + '<span style="font-size:12.5px;font-weight:700;min-width:96px">基线权重占比：</span>'
          + '<div style="flex:1;height:16px;border-radius:8px;overflow:hidden;display:flex;background:rgba(148,163,184,0.2)">'
          + '<div style="width:'+cur.pop+'%;background:#0ea5e9;color:#fff;font-size:10.5px;line-height:16px;text-align:center;font-weight:700">'+(cur.pop>=20?'行业 '+cur.pop+'%':'')+'</div>'
          + '<div style="width:'+cur.self+'%;background:#8b5cf6;color:#fff;font-size:10.5px;line-height:16px;text-align:center;font-weight:700">'+(cur.self>=20?'个人习惯 '+cur.self+'%':'')+'</div>'
          + '</div><span class="sim-pill" style="background:'+cur.clr+';color:#fff">'+cur.tier+'</span></div>'
          + '<div class="sim-caption"><span>'+cur.msg+'</span></div>';
      };
    }), 2200);
  })();
  // FAQ colleague question collector (LAN API + graceful offline copy fallback)
  (function initFaqCollector(){
    var askerEl = document.getElementById('faq-asker');
    var inputEl = document.getElementById('faq-input');
    var submitBtn = document.getElementById('faq-submit-btn');
    var copyBtn = document.getElementById('faq-copy-btn');
    var msgEl = document.getElementById('faq-msg');
    var listEl = document.getElementById('faq-list');
    var badgeEl = document.getElementById('faq-api-badge');
    if (!inputEl || !submitBtn) return;
    var apiBase = (location.protocol === 'http:' || location.protocol === 'https:')
      ? '/api/v1/skin/faq-questions'
      : 'http://192.168.2.140:8283/api/v1/skin/faq-questions';
    function escHtml(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
    function renderList(items){
      if (!listEl) return;
      if (!items || !items.length){
        listEl.innerHTML = '<div style="font-size:11.5px;color:#94a3b8">暂无待补充疑问，欢迎提交你的第一个问题。</div>';
        return;
      }
      listEl.innerHTML = '<div style="font-size:11.5px;font-weight:600;color:#475569;margin-bottom:2px">📋 已收集的同事疑问（' + items.length + ' 条）：</div>'
        + items.map(function(it){
          return '<div style="padding:6px 10px;border-radius:6px;background:rgba(37,99,235,0.06);border:1px solid rgba(37,99,235,0.16);font-size:12px;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">'
            + '<span><b>' + escHtml(it.asker || '匿名同事') + '：</b>' + escHtml(it.question) + '</span>'
            + '<span style="font-size:11px;color:#64748b;white-space:nowrap">' + escHtml(it.created_at || '') + ' · ' + (it.status === 'answered' ? '✅ 已补图解' : '🟡 待补充') + '</span>'
            + '</div>';
        }).join('');
    }
    function loadList(){
      fetch(apiBase).then(function(r){ return r.json(); }).then(function(j){
        var arr = (j && Array.isArray(j.data)) ? j.data : (Array.isArray(j) ? j : []);
        if (badgeEl){ badgeEl.textContent = '🟢 已连接平台提问库（提交即落库）'; badgeEl.className = 'tag tag-green'; }
        renderList(arr);
      }).catch(function(){
        if (badgeEl){ badgeEl.textContent = '📄 离线浏览模式（可点复制问题发送）'; badgeEl.className = 'tag tag-amber'; }
      });
    }
    loadList();
    submitBtn.onclick = function(){
      var q = (inputEl.value || '').trim();
      var asker = (askerEl && askerEl.value || '').trim() || '匿名同事';
      if (!q){ msgEl.innerHTML = '<span style="color:#d97706">请先输入你的疑问内容</span>'; return; }
      submitBtn.disabled = true;
      fetch(apiBase, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asker: asker, question: q })
      }).then(function(r){ return r.json(); }).then(function(j){
        if (j && (j.code === 0 || j.data)){
          inputEl.value = '';
          msgEl.innerHTML = '<span style="color:#16a34a">✅ 已提交入库！我们会尽快补充成互动图解。</span>';
          loadList();
        } else {
          msgEl.innerHTML = '<span style="color:#dc2626">提交失败，可点右侧「复制问题」直接发给负责人。</span>';
        }
      }).catch(function(){
        msgEl.innerHTML = '<span style="color:#d97706">当前为离线打开，无法直连平台；请点击「复制问题」发给负责人。</span>';
      }).finally(function(){ submitBtn.disabled = false; });
    };
    if (copyBtn){
      copyBtn.onclick = function(){
        var q = (inputEl.value || '').trim();
        var asker = (askerEl && askerEl.value || '').trim() || '同事';
        if (!q){ msgEl.innerHTML = '<span style="color:#d97706">请先输入疑问再复制</span>'; return; }
        var txt = '【皮肤评估报告新疑问 - ' + asker + '】' + q;
        if (navigator.clipboard && navigator.clipboard.writeText){
          navigator.clipboard.writeText(txt).then(function(){
            msgEl.innerHTML = '<span style="color:#16a34a">📋 已复制，直接粘贴发给负责人即可！</span>';
          });
        } else {
          window.prompt('复制以下问题发给负责人：', txt);
        }
      };
    }
  })();
})();
</script>
</body>
</html>`;
}
