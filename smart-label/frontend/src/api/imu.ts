import request from "@/utils/request";

export interface ImuMeta {
  duration_ms: number;
  row_count: number;
  sample_rate_hz: number | null;
  start_timestamp: string | null;
}

const _metaCache = new Map<number, { ts: number; data: ImuMeta }>();
const _metaInflight = new Map<number, Promise<ImuMeta>>();
const META_TTL_MS = 60_000;

export const getImuMeta = (sampleId: number): Promise<ImuMeta> => {
  const hit = _metaCache.get(sampleId);
  if (hit && Date.now() - hit.ts < META_TTL_MS) {
    return Promise.resolve(hit.data);
  }
  const inflight = _metaInflight.get(sampleId);
  if (inflight) return inflight;
  const p = request
    .get<never, ImuMeta>(`/imu/${sampleId}/meta`)
    .then((data) => {
      _metaCache.set(sampleId, { ts: Date.now(), data });
      if (_metaCache.size > 100) {
        const first = _metaCache.keys().next().value;
        if (first !== undefined) _metaCache.delete(first);
      }
      return data;
    })
    .finally(() => {
      _metaInflight.delete(sampleId);
    });
  _metaInflight.set(sampleId, p);
  return p;
};
