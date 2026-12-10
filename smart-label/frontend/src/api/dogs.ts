import request from "@/utils/request";

export interface Dog {
  id: number;
  dog_code: string;
  name: string | null;
  breed: string | null;
  /** 这只狗戴的哪个机位（IMU1…）；留空按 dog_code 推断 */
  imu: string | null;
  /** 项圈佩戴起止日期（同设备换狗时用于按日期区分历史与新狗） */
  imu_start_date?: string | null;
  imu_end_date?: string | null;
  /** 别名，逗号分隔：NAS 照片目录名、拼音、小名 */
  aliases: string | null;
  /** 场所：影棚 / 狗场 */
  site: string | null;
  /** 笼位/房间（如 1号笼 / 1号房） */
  location?: string | null;
  /** 体型：大 / 中 / 小。不按体重自动分——同样 13kg，法斗是中型，小体金毛是大型幼犬 */
  size: string | null;
  /** 最新皮肤评估：S0 / S1 / S2 */
  skin_level: string | null;
  skin_level_date?: string | null;
  /** 自动同步自「皮肤评估」兽医看图最新评级 */
  vet_skin_level?: string | null;
  vet_skin_date?: string | null;
  vet_skin_raters?: string[];
  /** 入库皮肤评估：S0 / S1 / S2（建档当天基线，不随治疗变） */
  intake_skin_level: string | null;
  intake_skin_date?: string | null;
  intake_skin_note: string | null;
  /** 出生日期。年龄不存数字存生日——存「3岁」第二年就错了 */
  birth_date: string | null;
  remark: string | null;
  /** 下面几个是后端算出来的：年龄、最新一次的体重/颈围 */
  age_text: string | null;
  latest_weight_kg: number | null;
  latest_neck_cm: number | null;
  latest_measured_on: string | null;
  n_measurements: number;
  /** NAS 上存了几张照片 */
  n_photos: number;
  created_at: string;
}

export const listDogs = () => request.get<never, Dog[]>("/dogs");

export const createDog = (body: {
  dog_code: string;
  name?: string;
  breed?: string;
  imu?: string;
  aliases?: string;
  site?: string;
  location?: string;
  size?: string;
  skin_level?: string;
  intake_skin_level?: string;
  intake_skin_note?: string;
  birth_date?: string;
  remark?: string;
}) =>
  request.post<never, Dog>("/dogs", body);

export const updateDog = (
  id: number,
  body: Partial<
    Pick<
      Dog,
      | "name"
      | "breed"
      | "imu"
      | "imu_start_date"
      | "imu_end_date"
      | "aliases"
      | "site"
      | "location"
      | "size"
      | "skin_level"
      | "skin_level_date"
      | "intake_skin_level"
      | "intake_skin_date"
      | "intake_skin_note"
      | "birth_date"
      | "remark"
    >
  >
) =>
  request.patch<never, Dog>(`/dogs/${id}`, body);

export const deleteDog = (id: number) => request.delete<never, null>(`/dogs/${id}`);

/** 一次称重/量围度。体重会变，所以按次记录，不是狗身上的一个字段 */
export interface DogMeasurement {
  id: number;
  dog_id: number;
  measured_on: string;
  weight_kg: number | null;
  neck_cm: number | null;
  note: string | null;
  created_at: string;
}

export const listMeasurements = (dogId: number) =>
  request.get<never, DogMeasurement[]>(`/dogs/${dogId}/measurements`);
export const addMeasurement = (
  dogId: number,
  body: { measured_on: string; weight_kg?: number | null; neck_cm?: number | null; note?: string }
) => request.post<never, DogMeasurement>(`/dogs/${dogId}/measurements`, body);
export const deleteMeasurement = (dogId: number, id: number) =>
  request.delete<never, null>(`/dogs/${dogId}/measurements/${id}`);

/** 一张照片或一段视频。token 是签名的，直接拼进 <img>/<video> 的 src 用 */
export interface DogPhoto {
  filename: string;
  kind: "image" | "video";
  size_bytes: number;
  uploaded_at: string;
  token: string;
}

export const listDogPhotos = (dogId: number) => request.get<never, DogPhoto[]>(`/dogs/${dogId}/photos`);

export const uploadDogPhoto = (dogId: number, file: File) => {
  const fd = new FormData();
  fd.append("file", file);
  // 关掉超时：全局是 15s，几百 MB 的视频从局域网传上去也不止 15s，
  // 不关的话大文件必然在传到一半时被 axios 掐断
  return request.post<never, { filename: string; token: string }>(`/dogs/${dogId}/photos`, fd, { timeout: 0 });
};

export const deleteDogPhoto = (dogId: number, filename: string) =>
  request.delete<never, null>(`/dogs/${dogId}/photos/${encodeURIComponent(filename)}`);

/** <img>/<video> 带不了 Authorization 头，所以走 URL 里的签名 token；后端支持 Range，视频能拖进度条 */
export const dogPhotoUrl = (dogId: number, filename: string, token: string) =>
  `/api/v1/dogs/${dogId}/photos/${encodeURIComponent(filename)}/stream?token=${token}`;

/** 标 / 取消「重点护理」（皮肤跟踪重点盯的几只；管理员） */
export const setDogCareFocus = (id: number, on: boolean) =>
  request.put<never, { id: number; care_focus: boolean }>(`/dogs/${id}/care-focus`, { on });

/** 日常护理 / 治疗记录专项 */
export interface CareLogDog {
  id: number;
  dog_code: string;
  name: string;
  intake_skin_level: string | null;
  intake_skin_date: string | null;
  intake_skin_note: string | null;
  skin_level: string | null;
  imu: string | null;
  imu_start_date: string | null;
  imu_end_date: string | null;
  remark: string | null;
}

export interface CareLogEvent {
  id: number;
  site: string;
  event_date: string | null;
  date_label: string;
  category: string | null;
  title: string;
  note: string | null;
  entries: Record<string, { done: boolean; note: string | null }>;
}

export interface CareLogMatrix {
  site: string;
  site_counts?: Record<string, number>;
  dogs: CareLogDog[];
  events: CareLogEvent[];
}

export interface DogCareTimelineItem {
  event_id: number;
  event_date: string | null;
  date_label: string;
  category: string | null;
  title: string;
  note: string | null;
}

export const getCareLogs = (site: string) =>
  request.get<never, CareLogMatrix>("/dogs/care-logs", { params: { site } });

export const createCareEvent = (body: {
  site: string;
  event_date?: string | null;
  date_label?: string | null;
  category?: string | null;
  title: string;
  note?: string | null;
  dog_ids: number[];
}) => request.post<never, { id: number; date_label: string; title: string }>("/dogs/care-logs/events", body);

export const updateCareEvent = (
  eventId: number,
  body: {
    event_date?: string | null;
    date_label?: string | null;
    category?: string | null;
    title?: string;
    note?: string | null;
  }
) => request.patch<never, { id: number }>(`/dogs/care-logs/events/${eventId}`, body);

export const deleteCareEvent = (eventId: number) =>
  request.delete<never, null>(`/dogs/care-logs/events/${eventId}`);

export const toggleCareEntry = (eventId: number, dogId: number, body: { done: boolean; note?: string | null }) =>
  request.put<never, { event_id: number; dog_id: number; done: boolean }>(
    `/dogs/care-logs/events/${eventId}/dogs/${dogId}`,
    body
  );

export const listDogCareLogs = (dogId: number) =>
  request.get<never, DogCareTimelineItem[]>(`/dogs/${dogId}/care-logs`);
