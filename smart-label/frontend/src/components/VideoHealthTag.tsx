import { Tag, Tooltip } from "antd";
import { useQuery } from "@tanstack/react-query";
import request from "@/utils/request";

type Verdict = "ok" | "partial" | "blank" | "broken" | "pending";
interface CamCheck { verdict: Verdict; dark?: number; sampled?: number; error?: string | null }
export interface ProjectHealth { by_sample: Record<string, Record<string, CamCheck>>; pending: number }

export const getProjectVideoHealth = (pid: number) =>
  request.get<never, ProjectHealth>(`/video-checks/project/${pid}`);

export const getSampleVideoHealth = (sid: number) =>
  request.get<never, Record<string, CamCheck>>(`/video-checks/sample/${sid}`);

/** 工作台视角按钮上的短字：黑屏 / 部分黑 / 坏；正常或没查完返回 undefined */
export const blankBadgeOf = (c?: CamCheck): string | undefined =>
  !c ? undefined : c.verdict === "blank" ? "黑屏" : c.verdict === "partial" ? "部分黑" : c.verdict === "broken" ? "读不出" : undefined;

/** 一个项目一个请求，任务列表每一行共用同一份缓存；还有没查完的就每 20 秒再拉一次。 */
export function useProjectVideoHealth(pid: number | undefined) {
  return useQuery({
    queryKey: ["video-health", pid],
    queryFn: () => getProjectVideoHealth(pid as number),
    enabled: !!pid,
    staleTime: 60_000,
    refetchInterval: (q) => ((q.state.data?.pending ?? 0) > 0 ? 20_000 : false),
  });
}

const SLOT_ZH: Record<string, string> = { cam1: "视角1", cam2: "视角2", cam3: "视角3" };

/** 任务列表「样本」列里：只标有问题的那几路（黑屏 / 部分黑屏 / 读不出），正常的不占地方。 */
export function VideoHealthTag({ projectId, sampleId }: { projectId: number; sampleId: number }) {
  const { data } = useProjectVideoHealth(projectId);
  const cams = data?.by_sample?.[String(sampleId)];
  if (!cams) return null;
  const entries = Object.entries(cams);
  const bad = entries.filter(([, c]) => c.verdict === "blank" || c.verdict === "partial" || c.verdict === "broken");
  if (!bad.length) return null;
  const allBlank = entries.every(([, c]) => c.verdict === "blank" || c.verdict === "broken");
  const tip = bad
    .map(([slot, c]) =>
      c.verdict === "blank"
        ? `${SLOT_ZH[slot] ?? slot}：整段黑屏（抽 ${c.sampled} 帧全黑），摄像头没拿到画面`
        : c.verdict === "partial"
          ? `${SLOT_ZH[slot] ?? slot}：部分黑屏（抽 ${c.sampled} 帧里 ${c.dark} 帧黑），中途掉线或中途才接上`
          : `${SLOT_ZH[slot] ?? slot}：视频读不出来${c.error ? `（${c.error}）` : ""}`)
    .join("\n");
  if (allBlank) {
    return (
      <Tooltip title={<span style={{ whiteSpace: "pre-line" }}>{`每一路视频都没画面，只能看 IMU\n${tip}`}</span>}>
        <Tag color="red" style={{ marginRight: 0 }}>无画面</Tag>
      </Tooltip>
    );
  }
  return (
    <>
      {bad.map(([slot, c]) => (
        <Tooltip key={slot} title={<span style={{ whiteSpace: "pre-line" }}>{tip}</span>}>
          <Tag color={c.verdict === "partial" ? "orange" : "red"} style={{ marginRight: 0 }}>
            {SLOT_ZH[slot] ?? slot}{c.verdict === "blank" ? "黑屏" : c.verdict === "partial" ? "部分黑" : "坏"}
          </Tag>
        </Tooltip>
      ))}
    </>
  );
}
