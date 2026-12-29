"""
扫描 NAS 上 data_raw/ 目录，按会话前缀分组 2或3路视频+IMU CSV，写入 samples 表
（cam1+cam2 必须都有，cam3 可选，兼容早期只录2路的历史数据）。
沿用 label_studio/upload_server.py 里已验证过的多摄像头文件名分组逻辑：
    multicam_{date}_{time}_cam{N}_imu{N}_...raw.{mp4,csv}
会话前缀 = 文件名去掉 "_cam{N}..." 之后的部分。

一个会话（同一批固定摄像头）下可能有不止一个 IMU 的 CSV——比如同一空间、
同一套三路摄像头，好几只狗依次背不同 IMU 设备录，摄像头只录一份，IMU CSV
却有好几份。视频按 cam 编号分组、CSV 按 imu 编号分组，两者分开处理：一个
会话有几个 IMU 就产出几个样本，都指向同一份视频；只有 1 个 IMU 时样本编号
一律带 "_imu{N}" 后缀（不管这个会话有几个 IMU；文件名里的 cam 编号
在 CSV 上只是模板带出来的，不代表跟哪个 IMU 强绑定，不能拿来做分组键）。

文件名里可以再带一段可选的 "_dog{编号}"（比如 ..._imu1_dog7_raw.csv），
标出这份 IMU 数据是哪只狗的——现在采集端还没加这个，所以是可选的，新旧
文件名都要兼容。碰到没见过的 dog 编号会自动在 dogs 表建档（只有编号，
名字/品种之类的信息留到管理页面再补）；没带 dog 编号的样本 dog_id 留空，
不强制。视频文件名上如果也带了这段（一般是从 CSV 那份模板抄过来的），
忽略不用——同一批视频是给好几只狗共用的，不该被某一个 dog 编号绑定。

扫描在后台异步跑（不阻塞请求线程），前端通过轮询状态接口显示进度条。

性能设计（一万级session规模下验证过原版本会很慢，这里做了两处优化）：
1. 存在性检查批量查询：原来每个session单独查一次"是否已存在"，上万个session
   就是上万次数据库往返。改成扫描开始时一次性把所有已存在的sample_code/
   media relative_path拉出来放进内存set，成员判断变成O(1)。
2. ffprobe/CSV行数统计并发跑：这两个操作是"起外部进程/读文件"的IO密集型
   同步调用，原来是新session挨个串行跑。改成 asyncio.to_thread + 信号量
   限流并发（默认8路并发），数据库写入仍然串行（保证SAVEPOINT语义），
   但最耗时的探测环节被并行化了。
"""

import asyncio
import os
import re
import time
from dataclasses import dataclass, field
from datetime import date

from sqlalchemy import or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.dog import Dog
from app.models.media_file import MediaFile, MediaFileType
from app.models.sample import ImportStatus, Sample
from app.models.user import User
from app.services.sample_dedupe_service import merge_duplicate_samples
from app.utils.ffprobe import count_csv_rows, measure_csv_hz, probe_video_reason

# MySQL 的 range optimizer 有 8MB 内存上限（range_optimizer_max_mem_size），
# IN 列表长到几千个元素就会放弃走索引范围、退化成全表扫，日志里刷一堆
# "Range optimization was not done for this query"。全量扫描时 candidates
# 有好几万个（旧数据是 10s 一个片段，一天就上万个文件），所以这里的 IN 一律分批。
_IN_CHUNK = 1000


async def _scalars_in_chunks(db: AsyncSession, column, values) -> set:
    """按 column IN (...) 查一列值，自己分批，返回查到的集合。"""
    vals = list(values)
    found: set = set()
    for i in range(0, len(vals), _IN_CHUNK):
        chunk = vals[i : i + _IN_CHUNK]
        found |= set((await db.execute(select(column).where(column.in_(chunk)))).scalars())
    return found


# 第4段 dog 编号是可选的，现在的采集端还没带这个，得兼容没有这一段的旧文件名
_CAM_RE = re.compile(r"^(.+?)_cam(\d+)_imu(\d+)(?:_dog([A-Za-z0-9]+))?", re.IGNORECASE)
# 单摄像头录制没有 cam 编号：multi_20260814_105828977_imu1_raw.mp4/.csv
# 早期 imu_camera_sync_multi.py 录的是这个形状，归到 cam1。
#
# ⚠ 必须把 multicam_ 排除掉。多路录制会在配对文件之外，另外给每个设备写一份
# 原始流水：multicam_20260909_190255051_imu9_raw.csv。它同样没有 cam 编号，
# 但它不是"单摄像头样本"，而是多路会话里的一个附属文件。
# 认了它的后果很隐蔽：它跟配对的 ..._cam1_imu9_raw.csv 会落到同一个 csvs[9]
# 上，谁先扫到用谁——而两者的时间轴不一样（配对那份按视频起止裁过，这份是
# 整段），选错了样本的 t0 就偏了，导入进来的标注会整体错位，而且看不出来。
_ONECAM_RE = re.compile(
    r"^(?!multicam)(.+?)_imu(\d+)(?:_dog([A-Za-z0-9]+))?(?:_raw)?$", re.IGNORECASE
)
# 公用视角的视频：{base}_camN_raw.mp4，没有 imu 号。只在配对场地（狗场）算数。
_SHAREDCAM_RE = re.compile(r"^(.+?)_cam(\d+)_raw$", re.IGNORECASE)
_DATE_RE = re.compile(r"(\d{4})(\d{2})(\d{2})")
_PROBE_CONCURRENCY = 8
# 手上的设备最高 200Hz，量出比这还高只可能是量错了
_IMPOSSIBLE_HZ = 500.0

# 「NAS 上文件已经没了」的样本，import_error 打这个前缀。界面按它筛出来一键清理，
# 所以是约定好的常量，不是随手拼的字符串——改这里就等于改接口。
MISSING_FILES_PREFIX = "NAS 上文件已不存在："

# 「一间一狗一摄像头」的场地。这些场地的日期目录带站点后缀（2026_9_11_gouchang），
# 采集端按 PAIRS 给每只狗单独配了摄像头，文件名里的 _camN_imuM 是真的配对关系。
# 只有这些目录走按 IMU 配对的逻辑；其余目录（影棚、以及所有旧数据）一律保持
# 原来的「三路共用」行为，已导入的样本不会因为这次改动而变。
_PAIRED_SITE_SUFFIXES = ("_gouchang", "_bolangwang")


def _is_paired_site_dir(data_raw_dir: str, root: str) -> bool:
    """root 是否落在某个带配对站点后缀的日期目录里。"""
    rel = os.path.relpath(root, data_raw_dir)
    if rel in (".", os.curdir):
        return False
    return any(
        part.lower().endswith(_PAIRED_SITE_SUFFIXES)
        for part in rel.replace("\\", "/").split("/")
        if part
    )


@dataclass
class ScanProgress:
    status: str = "idle"  # idle | running | done | error
    total_groups: int = 0
    processed: int = 0
    created: int = 0
    skipped_existing: int = 0
    verified: int = 0
    errors: int = 0
    detail: list[str] = field(default_factory=list)
    error_message: str | None = None
    started_at: float | None = None
    elapsed_sec: float = 0.0
    estimated_remaining_sec: float | None = None

    def tick(self) -> None:
        """每处理完一个session调用一次，刷新耗时/预计剩余时间。"""
        if self.started_at is None:
            return
        self.elapsed_sec = time.time() - self.started_at
        if self.processed > 0 and self.elapsed_sec > 0:
            rate = self.processed / self.elapsed_sec
            remaining = max(self.total_groups - self.processed, 0)
            self.estimated_remaining_sec = remaining / rate if rate > 0 else None


# 单进程内只允许一个扫描任务在跑；进度状态直接放内存里，不用建表
# （这是一次性管理员操作，不需要跨进程/重启后仍可查的持久化）。
_progress = ScanProgress()
_scan_lock = asyncio.Lock()


def get_progress() -> ScanProgress:
    return _progress


async def start_scan_background(nas_root: str, admin_id: int) -> bool:
    """已有扫描在跑则返回 False（不重复启动）；否则后台起一个任务，立即返回 True。"""
    if _scan_lock.locked():
        return False
    asyncio.create_task(run_scan(nas_root, admin_id))
    return True


async def run_scan(nas_root: str, admin_id: int) -> None:
    """跑一次完整扫描；供 web 触发（start_scan_background）和定时任务（scheduler）共用。"""
    global _progress
    async with _scan_lock:
        _progress = ScanProgress(status="running", started_at=time.time())
        try:
            async with SessionLocal() as db:
                admin = await db.get(User, admin_id)
                if admin is None:
                    raise RuntimeError("admin user not found")
                await _do_scan(db, nas_root, admin)
                # 扫完顺手把历史 bug 留下的重复样本（不带 _imu 后缀的旧行）并掉，
                # 幂等，没重复就什么都不做；两边都有任务的会留在 detail 里提示人工处理
                merged, kept = await merge_duplicate_samples(db, apply=True, log=_progress.detail.append)
                if merged or kept:
                    _progress.detail.append(f"重复样本清理：合并删除 {merged} 个，保留待人工处理 {kept} 个")
            _progress.status = "done"
        except Exception as exc:  # noqa: BLE001 后台任务异常不能让进程崩，记录状态即可
            _progress.status = "error"
            _progress.error_message = f"{type(exc).__name__}: {exc}"


def _parse_filename(filename: str) -> tuple[str, int, int, str | None] | None:
    stem = os.path.splitext(filename)[0]
    match = _CAM_RE.match(stem)
    if match:
        return match.group(1), int(match.group(2)), int(match.group(3)), match.group(4)
    # 带 cam 编号的先试；没有 cam 编号的按单摄像头算，归到 cam1
    match = _ONECAM_RE.match(stem)
    if match:
        return match.group(1), 1, int(match.group(2)), match.group(3)
    return None


def _parse_session_date(session_key: str) -> date | None:
    match = _DATE_RE.search(session_key)
    if not match:
        return None
    try:
        return date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
    except ValueError:
        return None


def _is_raw(rel_path: str) -> bool:
    """文件名以 _raw 结尾 = 采集端的原始流（没降过采样）。"""
    return os.path.splitext(os.path.basename(rel_path))[0].lower().endswith("_raw")


def _scan_filesystem(data_raw_dir: str, nas_root: str) -> dict[str, dict]:
    """
    纯文件系统遍历，不涉及数据库/子进程，跑在线程池里避免阻塞事件循环。

    视频按 cam 编号分组、CSV 按 imu 编号分组，两者分开——一个空间三路固定摄像头
    可以被好几个不同的 IMU 设备共用同一批视频（多只狗依次在同一空间录，各自
    背一个 IMU，摄像头只录了一份）。之前这里把视频和 CSV 混在同一个"按cam
    编号"的字典里，同一个 cam 编号下如果有多个 imu 编号的 CSV（文件名里的
    cam 编号只是巧合/模板带出来的，不代表跟哪个 IMU 强绑定），后写入的会直接
    覆盖先写入的，其余 IMU 的 CSV 就这样丢了、一声不吭——只会生成一个样本，
    而不是每个 IMU 各一个样本。
    """
    groups: dict[str, dict] = {}
    # 站点目录 → 这一天**任何一个 session** 里被配对过的 cam 编号。
    #
    # 为什么要跨 session 累计：狗场是一间一狗一摄像头，但**不是每场六只狗都在**。
    # 某一场少一只狗，那个房间的摄像头这一场就没有配对文件——按单个 session 判的话
    # 它会被当成"公用"，于是**一个空房间的画面被挂给了当场所有的狗**。
    # 现实里就是这样：16:00 那场 imu17 没上，cam5 那一路没配对，
    # 结果每只狗都多出一路空房间的地砖。
    #
    # 真正的公用（天花板）在**整天所有场次里都没有**配对文件。
    site_paired_cams: dict[str, set[int]] = {}
    for root, _dirs, files in os.walk(data_raw_dir):
        paired_dir = _is_paired_site_dir(data_raw_dir, root)
        for fname in files:
            ext = os.path.splitext(fname)[1].lower().lstrip(".")
            if ext not in ("mp4", "csv"):
                continue

            # 公用视角：{base}_camN_raw.mp4，没带 imu 号。
            # 狗场天花板那路是 6 只狗共用的，采集端配对时给每只狗各写了一个文件名，
            # 6 个名字指向同一段视频；清理脚本把那 6 份删掉，只留这一份没带 imu 号的。
            # 它不属于任何一只狗，而是属于所有狗——下面给每个样本都挂上。
            shared = _SHAREDCAM_RE.match(os.path.splitext(fname)[0]) if ext == "mp4" else None
            if shared is not None:
                session_key = shared.group(1)
                full_path = os.path.join(root, fname)
                g = groups.setdefault(
                    session_key,
                    {
                        "videos": {},
                        "csvs": {},
                        "videos_by_imu": {},
                        "shared_videos": {},
                        "paired_site": False,
                        "site_dir": root,
                    },
                )
                g.setdefault("site_dir", root)
                if paired_dir:
                    g["paired_site"] = True
                    g["shared_videos"].setdefault(
                        int(shared.group(2)), os.path.relpath(full_path, nas_root)
                    )
                continue

            parsed = _parse_filename(fname)
            if parsed is None:
                continue
            session_key, cam_idx, imu_idx, dog_code = parsed
            full_path = os.path.join(root, fname)
            rel_path = os.path.relpath(full_path, nas_root)
            g = groups.setdefault(
                session_key,
                {
                    "videos": {},
                    "csvs": {},
                    "videos_by_imu": {},
                    "shared_videos": {},
                    "paired_site": False,
                    "site_dir": root,
                },
            )
            g.setdefault("site_dir", root)
            if paired_dir:
                g["paired_site"] = True
            if ext == "mp4":
                # 文件名里的 imu 号说明这一路视频是配给哪只狗的：
                #   multicam_..._cam1_imu9_raw.mp4  = 小白那间的画面
                #   multicam_..._cam7_imu9_raw.mp4  = 天花板那路，也配给小白
                # 狗场是一间一狗一摄像头，这个配对关系就是采集端 PAIRS 定的，
                # 丢掉它的后果见下面 cam_paths 那段。
                g["videos_by_imu"].setdefault(imu_idx, {}).setdefault(cam_idx, rel_path)
                # 全站点累计：这一路在**今天任何一场**里配对过
                site_paired_cams.setdefault(root, set()).add(cam_idx)
                # 同一路摄像头正常只有一份视频；万一撞了（不同 imu 编号的文件名
                # 巧合落到同一个 cam 编号），保留先扫到的那份，不用后写的覆盖。
                # 视频文件名上就算带了 dog 编号也不用——同一批视频是给好几只
                # 狗共用的，不该被某一个 dog 编号绑定，只有 CSV 上的才算数。
                g["videos"].setdefault(cam_idx, rel_path)
            else:
                # 同一次录制可能在 NAS 上存了两份：..._raw.csv（采集端的原始
                # 50Hz）和 ..._resampled16hz.csv（当场降过采样的）。文件名里
                # _camN_imuM 之前的部分完全一样，所以它们会落到同一个 key 上，
                # 先扫到谁就用谁——扫描顺序决定用哪一份，等于随机。
                # 明确规则：有 raw 就用 raw（原始流信息最全，降采样这边自己会做），
                # 没有 raw 才用降过的（8-11 之前只有降过的）。
                prev = g["csvs"].get(imu_idx)
                if prev is None or (_is_raw(rel_path) and not _is_raw(prev["path"])):
                    g["csvs"][imu_idx] = {"path": rel_path, "dog_code": dog_code}

    # 把站点级的结果挂回每个 group，下面组装 cam 的时候用
    for g in groups.values():
        g["site_paired_cams"] = set(site_paired_cams.get(g.get("site_dir", ""), ()))
    return groups


def probe_any_cam(nas_root: str, cam_paths: dict[int, str]) -> tuple[dict | None, str | None]:
    """按 cam1→cam2→cam3 探时长，第一个成功的就用它。→ (probe, 失败说明)

    原来只探 cam1，探不出来样本照建、video_duration_sec 留空，界面上就是
    `08:00:14 ~ ?`、总时长 `-`，而且**一声不吭**。两件事都要改：

    ① 顺着往下试。同一次录制各路时长一样，cam1 这次读不出来不代表 cam2 也读不
       出来——真实数据里 2026-09-15 有 7 个样本缺时长，事后单独重探**全部**探得
       出来，其中一个还是用 cam1 探出来的，说明当时失败的是探测本身、不是文件。
    ② 全失败的话把**原因**带回去（超时 / 编码坏 / 文件不在），让导入日志里能看见。
       否则只能事后跑 backfill_video_probe 才知道有这回事。
    """
    if not cam_paths:
        return None, "没有视频路径"
    fails: list[str] = []
    for slot in sorted(cam_paths):
        rel = cam_paths[slot]
        full = os.path.join(nas_root, rel)
        if not os.path.isfile(full):
            fails.append(f"cam{slot} 文件不在")
            continue
        got, why = probe_video_reason(full)
        # duration 为 0/空不算成功：写进去界面从 `?` 变成 `-`，**看着像修好了**
        if got and got.get("duration_sec"):
            return got, None
        fails.append(f"cam{slot} {why or 'duration 为空'}")
    return None, "；".join(fails)


def _probe_group_sync(nas_root: str, cam_paths: dict[int, str], csv_rel: str) -> dict:
    """一个session的全部探测工作（IO密集，在线程池里跑）。"""
    all_files = [*cam_paths.values(), csv_rel]
    missing = [p for p in all_files if not os.path.isfile(os.path.join(nas_root, p))]
    probe, probe_fail = probe_any_cam(nas_root, cam_paths)
    csv_full = os.path.join(nas_root, csv_rel)
    row_count = count_csv_rows(csv_full)
    # 采样率按文件量，不按全局假设：8-11 之前是采集端就降到 16Hz 的，8-11 起才是
    # 50Hz 原始流，混在一起按同一个频率处理，重采样和特征窗口全错
    sample_hz = measure_csv_hz(csv_full)
    total_size = sum(
        os.path.getsize(os.path.join(nas_root, p)) for p in all_files if os.path.isfile(os.path.join(nas_root, p))
    )
    return {"missing": missing, "probe": probe, "probe_fail": probe_fail,
            "row_count": row_count, "total_size": total_size, "sample_hz": sample_hz}


def genuinely_shared_cams(group: dict) -> dict[int, str]:
    """这一场里哪几路是**真·公用**（该挂给当场每只狗）。

    判据：有不带 imu 号的 `{base}_camN_raw.mp4`，**而且这一路在整个站点目录
    （= 这一天这个场地的所有场次）里从来没有过配对文件**。

    为什么必须按站点目录、不能按单场：狗场一间一狗一摄像头，但**不是每场
    六只狗都在**。少一只狗的那场，那个房间的摄像头这一场没有配对文件——
    只看这一场的话它会被当成"公用"，于是**一个空房间的画面被挂给了当场
    所有的狗**。真实数据里就是这样：16:00 那场 imu17 没上，cam5 没配对，
    结果每只狗都多出一路空房间的地砖，平台上看起来就是"狗场怎么是 3 路"。

    真正的公用（天花板 cam7）在整天所有场次里都没有配对文件。
    """
    videos_by_imu = group.get("videos_by_imu") or {}
    paired_cams = set(group.get("site_paired_cams") or ())
    if not paired_cams:
        # 兜底：没有站点级信息时退回按本场算（老数据/老调用方）
        paired_cams = {cam for cams in videos_by_imu.values() for cam in cams}
    return {
        cam: path
        for cam, path in (group.get("shared_videos") or {}).items()
        if cam not in paired_cams
    }


def session_has_video(group: dict) -> bool:
    """这一场有没有能用的视频。

    影棚 / 旧数据：必须有 cam1（三路共用，cam1 是主机位，没它标注无从谈起）。
    配对站点（狗场）：**任何一路**都行。狗场是两台采集机各录一半房间
    （cam1~3 + cam4~7），各自的 session 时间戳差几秒，落成两个 session：
    第二台那场只有 cam4~cam7、没有 cam1——按"必须有 cam1"判，imu15~20
    整场被当成"一路视频都没有"跳掉，NAS 上明明有。
    """
    videos = group.get("videos") or {}
    if 1 in videos:
        return True
    # 户外那种机器（博朗旺 3 号机）：几路摄像头拍整片场地，不跟哪只狗一一对应，
    # 录下来只有不带 imu 号的 {base}_camN_raw.mp4 + 各项圈的 CSV——这也算有视频
    return bool(group.get("paired_site")) and (bool(videos) or bool(group.get("shared_videos")))


def cams_for_imu(group: dict, imu_idx: int, shared_cams: dict[int, str],
                 shared_videos: dict[int, str] | None = None) -> dict[int, str]:
    """这只狗该挂哪几路 → {样本表的槽位: 相对路径}。

    抽成模块级函数是为了**修复脚本能复用同一份逻辑**——各写一份的话，
    修复脚本算出来的跟导入算出来的迟早不一样，而那时候"修复"反而在改坏。

    非配对站点（影棚、旧数据）一律用共用那三路，行为跟以前完全一样。
    """
    videos_by_imu = group.get("videos_by_imu") or {}
    paired_site = bool(group.get("paired_site")) and bool(videos_by_imu)
    if not paired_site:
        if not shared_cams and group.get("paired_site") and group.get("shared_videos"):
            # 户外那台：这一场一路配对视频都没有，只有拍全场的几路——当场每只狗都挂这几路
            # （按机位号从小到大占 cam1~3 三个槽）
            sv = shared_videos if shared_videos is not None else genuinely_shared_cams(group)
            return {slot: path for slot, (_c, path) in enumerate(sorted(sv.items()), start=1) if slot <= 3}
        return shared_cams
    if shared_videos is None:
        shared_videos = genuinely_shared_cams(group)
    own = videos_by_imu.get(imu_idx)
    if not own:
        # 配对站点里这只狗这一场没有自己那一路（摄像头挂了 / 没配上）。
        # **不能退回 shared_cams**——那是 videos[1..3]，也就是别人房间的画面，
        # 挂上去不报错、能播、能标，只是画面里的狗不是这只。宁可只给真公用那路
        # （天花板），一路都没有就交空的，上面会跳过这个样本
        return dict(shared_videos)
    # 自己那间的画面 + 真公用那路（天花板）。公用的 cam 编号跟自己那路撞了
    # 就不重复加。
    cams = dict(own)
    for cam_idx, path in shared_videos.items():
        cams.setdefault(cam_idx, path)
    # samples 表只有 cam1/cam2/cam3 三个位置，按摄像头编号从小到大占位
    return {
        slot: path
        for slot, (_cam, path) in enumerate(sorted(cams.items()), start=1)
        if slot <= 3
    }


def _plan_cam_path_fix(
    stored: tuple[str | None, str | None, str | None],
    cam_paths: dict[int, str],
    on_disk: set[str],
    exact: bool = False,
    pinned: set[int] | None = None,
) -> dict[int, str | None]:
    """
    一个样本上哪几路该改、改成什么。纯函数，不碰数据库/文件系统，好测。
    值是 None 表示**清掉这一路**。

    两种模式：

    exact=False（影棚、旧数据）：只动"存的那份在 NAS 上已经没了"和"本来就空着"
    的位置。文件还在就一律不碰——那边多只狗共用一组视频，同一个 cam 位置具体
    落到哪个文件名取决于扫描顺序，碰了只会来回改。

    exact=True（狗场这类一间一狗的配对站点）：按算出来的那份**对齐**，多出来的
    清掉。这边每一路挂给谁是文件名里写死的（_camN_imuM），不存在"哪个都行"。
    只补不删的话，早先按老逻辑存进去的那一路空房间画面会一直留着——文件还在
    NAS 上，上面那条规则永远碰不到它，界面上就是一只狗三个画面，其中一个是
    隔壁的空房间。

    pinned：**这几个槽位一律不碰**。装的是跨 session 挂上来的那一路（看全场的
    cam7，见 shared_cam_service）——它按定义就不在本 session 的 cam_paths 里，
    exact 模式会当成"多出来的"清掉。实测（2026-09-22）：挂好、画面也核对过了，
    点一次「立即扫描」就全被还原，而且一声不吭。
    """
    pinned = pinned or set()
    plan: dict[int, str | None] = {}
    for slot in (1, 2, 3):
        if slot in pinned:
            continue
        cur = stored[slot - 1]
        want = cam_paths.get(slot)
        if exact:
            # cam1 必填（见迁移 b7d3f61a90c4），算不出来时宁可不动也不清空
            if slot == 1 and not want:
                continue
            if (cur or None) != (want or None):
                plan[slot] = want
            continue
        if cur and cur in on_disk:
            continue
        if want and want != cur:
            plan[slot] = want
    return plan


async def _repair_sample_cam_paths(
    db: AsyncSession,
    nas_root: str,
    candidates: dict[str, dict],
    existing_codes: set[str],
    existing_media_paths: set[str],
) -> int:
    """
    已存在的样本：把指向"文件已经不在了"的那一路视频改回现在扫到的那一路，
    空着的位置顺手补上；狗场那种一间一狗的配对站点还会把**多出来的那一路清掉**。

    为什么需要：扫描只建新样本，已存在的一律跳过，样本上的视频路径就是第一次
    扫到时写下的那几个，之后再也不动。狗场先扫了一次（那时天花板那路还是
    {base}_cam7_imuM_raw.mp4 六份配对），再跑清理把六份删掉只留
    {base}_cam7_raw.mp4——样本上的路径还指着删掉的那份，界面上"视角2"就是一个
    打不开的空播放器，而 NAS 上公用那份明明在。

    只动两种位置，动不了别的：
      - 存的那份在 NAS 上已经不存在了 → 换成现在扫到的
      - 这个位置本来就空着 → 补上
    存的那份文件还在就一律不碰。影棚那种多只狗共用一组视频的，同一个 cam 位置
    具体落到哪个文件名取决于扫描顺序，碰了只会来回改，没有意义。
    """
    stale = [k for k in candidates if k in existing_codes]
    if not stale:
        return 0

    rows = (
        await db.execute(
            select(Sample).where(Sample.sample_code.in_(stale))
        )
    ).scalars().all()

    def _exists(paths: list[str]) -> set[str]:
        return {p for p in paths if os.path.isfile(os.path.join(nas_root, p))}

    stored_paths = [p for s in rows for p in (s.video_cam1_path, s.video_cam2_path, s.video_cam3_path) if p]
    on_disk = await asyncio.to_thread(_exists, stored_paths)

    fixed = 0
    for sample in rows:
        columns = {1: "video_cam1_path", 2: "video_cam2_path", 3: "video_cam3_path"}
        stored = (sample.video_cam1_path, sample.video_cam2_path, sample.video_cam3_path)
        info = candidates[sample.sample_code]
        # 跨 session 挂上来的那几路（看全场的 cam7）不参与重算：它按定义就不在
        # 本 session 的 cam_paths 里，不钉住的话每次扫描都会被当成"多出来的"清掉。
        # 人工在「机位核对」页改过的整场同理——那是人看着画面确认的，扫描不能拿
        # 文件名再算一遍把它盖回去
        pinned = {int(k[-1]) for k in (sample.video_offsets_ms or {}) if k.startswith("cam") and k[-1].isdigit()}
        if sample.video_cams:
            pinned |= {1, 2, 3}
        plan = _plan_cam_path_fix(stored, info["cam_paths"], on_disk,
                                  exact=bool(info.get("paired")), pinned=pinned)
        changed: list[str] = []
        for slot, want in sorted(plan.items()):
            cur = stored[slot - 1]
            setattr(sample, columns[slot], want)
            changed.append(f"cam{slot}: {os.path.basename(cur) if cur else '(空)'} → "
                           f"{os.path.basename(want) if want else '(清掉)'}")
            if want and want not in existing_media_paths:
                db.add(
                    MediaFile(
                        file_type=MediaFileType.raw_video,
                        relative_path=want,
                        content_type="video/mp4",
                    )
                )
                existing_media_paths.add(want)
        if changed:
            fixed += 1
            _progress.detail.append(f"修正 {sample.sample_code} 的视频路径：" + "；".join(changed))

    if fixed:
        await db.commit()
        _progress.detail.append(f"共修正 {fixed} 个已存在样本的视频路径")
    return fixed


def _classify_missing(items, nas_root: str):
    """
    哪些样本的文件没了、哪些又回来了。只读文件系统，不碰数据库，好测。

    items 是 (sample_id, video_cam1_path, imu_csv_path, import_error)。
    返回 (要标记的 [(id, 提示语)], 要解除标记的 [id])。
    """
    gone, back = [], []
    dir_ok: dict[str, bool] = {}
    for sid, cam1, csv_rel, err in items:
        rel_dir = os.path.dirname(csv_rel)
        full_dir = os.path.join(nas_root, rel_dir)
        if rel_dir not in dir_ok:
            dir_ok[rel_dir] = os.path.isdir(full_dir)
        flagged = bool(err and err.startswith(MISSING_FILES_PREFIX))
        if not dir_ok[rel_dir]:
            # 目录整个读不到：不判断，也不解除已有的标记
            continue
        missing = [
            p for p in (cam1, csv_rel) if p and not os.path.isfile(os.path.join(nas_root, p))
        ]
        if missing and not flagged:
            gone.append((sid, f"{MISSING_FILES_PREFIX}{', '.join(os.path.basename(p) for p in missing)}"))
        elif not missing and flagged:
            back.append(sid)
    return gone, back


async def _flag_missing_file_samples(db: AsyncSession, nas_root: str) -> int:
    """
    标出「NAS 上文件已经没了」的样本，供界面一键清理（/samples/missing-files）。

    为什么会有这种样本：当天重录过、或者人工把某一次录制删了，NAS 上文件没了，
    可样本行还在库里。点预览就是 No such file or directory，而且看不出是哪一步
    出的问题——扫描从来不回头看已有的样本，这种行会一直留着。

    ⚠ 只在「这个样本所在的日期目录还在」的前提下才标记。整个目录都读不到的一律
    跳过：NAS 没挂上、网线掉了、容器漏挂 volume，这些情况下所有文件都"不存在"，
    照标不误的话一次挂载抖动就能把库里所有样本标成待删，而人多半会直接点确认。
    目录还在、里面偏偏少了这几个文件，才是真的被删了。

    文件又回来了（比如重新拷了一份）就把标记清掉，不用人工处理。
    """
    rows = (
        await db.execute(
            select(Sample.id, Sample.video_cam1_path, Sample.imu_csv_path, Sample.import_error).where(
                Sample.imu_csv_path.isnot(None)
            )
        )
    ).all()
    if not rows:
        return 0

    gone, back = await asyncio.to_thread(_classify_missing, rows, nas_root)

    for sid, msg in gone:
        await db.execute(
            update(Sample)
            .where(Sample.id == sid)
            .values(import_status=ImportStatus.error, import_error=msg)
        )
    if back:
        await db.execute(
            update(Sample)
            .where(Sample.id.in_(back))
            .values(import_status=ImportStatus.verified, import_error=None)
        )
    if gone or back:
        await db.commit()
    if gone:
        _progress.detail.append(f"{len(gone)} 个样本的文件在 NAS 上已经没了，可在样本管理里一键清理")
    if back:
        _progress.detail.append(f"{len(back)} 个样本的文件又回来了，已解除标记")
    return len(gone)


async def _repair_media_rows(db: AsyncSession, nas_root: str) -> int:
    """
    给已存在的样本补回缺失的 media_files 登记。

    为什么会缺：media_files 按路径唯一，而同一次录制的 imu1~imu4 共用同一组 cam
    视频。删样本时如果按路径删登记，就会把兄弟样本的视频一起带走——那些任务
    打开就是「没有找到可播放的视频」，而 NAS 上文件明明还在。删那边已经改成
    只删没人再用的路径了，这里负责把之前已经删坏的补回来。

    也顺带覆盖别的情况：手动清过表、迁移时漏了、导入中途失败。
    只补 NAS 上真的存在的文件，不凭空造登记。
    """
    rows = (
        await db.execute(
            select(
                Sample.video_cam1_path, Sample.video_cam2_path, Sample.video_cam3_path, Sample.imu_csv_path
            )
        )
    ).all()
    wanted: dict[str, MediaFileType] = {}
    for cam1, cam2, cam3, csv_rel in rows:
        for p in (cam1, cam2, cam3):
            if p:
                wanted[p] = MediaFileType.raw_video
        if csv_rel:
            wanted[csv_rel] = MediaFileType.raw_imu_csv
    if not wanted:
        return 0
    have = await _scalars_in_chunks(db, MediaFile.relative_path, wanted.keys())
    missing = {p: t for p, t in wanted.items() if p not in have}
    if not missing:
        return 0

    def _existing(paths: list[str]) -> list[str]:
        return [p for p in paths if os.path.isfile(os.path.join(nas_root, p))]

    ok_paths = await asyncio.to_thread(_existing, list(missing.keys()))
    for p in ok_paths:
        ft = missing[p]
        db.add(
            MediaFile(
                file_type=ft,
                relative_path=p,
                content_type="text/csv" if ft == MediaFileType.raw_imu_csv else "video/mp4",
            )
        )
    if ok_paths:
        await db.commit()
        _progress.detail.append(f"补回 {len(ok_paths)} 条丢失的文件登记（视频/CSV 在 NAS 上但库里没有）")
    return len(ok_paths)


async def _backfill_sample_hz(db: AsyncSession, nas_root: str, limit: int = 4000) -> int:
    """
    给还没有采样率的老样本补上，顺带把明显量错的重量一遍。

    扫描只处理没见过的 sample_code，不会回头改已有的；而采样率是后加的字段，
    存量样本全是空的——空的话推理那边就用全局默认值（50Hz），对 8-11 之前那批
    16Hz 的数据就是错的。所以在这儿补一遍，量不出来的留空，下次再试。

    大于 _IMPOSSIBLE_HZ 的一律重量：手上的设备最高 200Hz，几千 Hz 只可能是量错
    的（狗场那批整包写入的 CSV 触发过一次，量出三四千 Hz）。量法修好了，但存下来
    的错值不会自己变对，这里顺手刷掉。
    """
    rows = (
        await db.execute(
            select(Sample.id, Sample.imu_csv_path)
            .where(
                or_(Sample.sample_hz.is_(None), Sample.sample_hz > _IMPOSSIBLE_HZ),
                Sample.imu_csv_path.isnot(None),
            )
            .limit(limit)
        )
    ).all()
    if not rows:
        return 0

    def _measure(items: list[tuple[int, str]]) -> list[tuple[int, float]]:
        out = []
        for sid, rel in items:
            hz = measure_csv_hz(os.path.join(nas_root, rel))
            if hz:
                out.append((sid, hz))
        return out

    measured = await asyncio.to_thread(_measure, [(r[0], r[1]) for r in rows])
    for sid, hz in measured:
        await db.execute(update(Sample).where(Sample.id == sid).values(sample_hz=hz))
    if measured:
        await db.commit()
        _progress.detail.append(f"补上 {len(measured)} 个样本的采样率")
    return len(measured)


async def _backfill_video_duration(db: AsyncSession, nas_root: str, limit: int = 4000) -> int:
    """给缺时长的老样本重探一遍（界面上那个 `08:00:14 ~ ?`、总时长 `-`）。

    **为什么删掉项目重建也没用**：标注项目删掉重建，samples 表一行都没动；
    而扫描只处理**没见过的 sample_code**，已有样本的 video_duration_sec 永远
    不会回头补。所以之前只有手动跑 backfill_video_probe 才会好。

    探测失败大多是**当时**的事（导入时 8 路并发读 NAS 顶到超时），文件本身没问题
    ——真实数据里 110 个缺时长的样本，重探补回了 95 个。所以跟采样率一样，每次
    扫描顺手补一遍：这次探不出来的留空，下次再试。

    真的读不出来的（截断 / 编码坏）ffprobe 会立刻非零退出、不重试，所以每次扫描
    为这些文件付出的代价很小，不会把扫描拖住。
    """
    rows = (
        await db.execute(
            select(Sample.id, Sample.video_cam1_path, Sample.video_cam2_path,
                   Sample.video_cam3_path)
            .where(or_(Sample.video_duration_sec.is_(None), Sample.video_duration_sec <= 0))
            .limit(limit)
        )
    ).all()
    if not rows:
        return 0

    def _probe_all(items):
        out = []
        for sid, c1, c2, c3 in items:
            cams = {i: p for i, p in enumerate((c1, c2, c3), 1) if p}
            got, _why = probe_any_cam(nas_root, cams)
            if got:
                out.append((sid, got))
        return out

    probed = await asyncio.to_thread(_probe_all, list(rows))
    for sid, got in probed:
        # 帧率/分辨率**只补空的**：原来有值说明那次探测成功过，别拿另一路的
        # 参数去盖（各路机位分辨率可能不同）
        await db.execute(
            update(Sample)
            .where(Sample.id == sid)
            .values(video_duration_sec=got["duration_sec"])
        )
        if got.get("fps"):
            await db.execute(
                update(Sample)
                .where(Sample.id == sid, Sample.video_fps.is_(None))
                .values(video_fps=got["fps"])
            )
        if got.get("width"):
            await db.execute(
                update(Sample)
                .where(Sample.id == sid, Sample.video_resolution.is_(None))
                .values(video_resolution=f"{got['width']}x{got['height']}")
            )
    if probed:
        await db.commit()
        _progress.detail.append(
            f"补上 {len(probed)} 个样本的视频时长"
            + (f"，还有 {len(rows) - len(probed)} 个探不出来"
               f"（多半是文件截断/编码坏，跑 backfill_video_probe 看详情）"
               if len(probed) < len(rows) else ""))
    return len(probed)


async def _do_scan(db: AsyncSession, nas_root: str, admin: User) -> None:
    # 先补登记再扫新数据：登记缺了的话，已有样本的视频点开就是"没有找到可播放的
    # 视频"，而扫描只处理新 sample_code，永远不会回头修已有的
    await _repair_media_rows(db, nas_root)
    # 标出 NAS 上已经没了的样本（当天重录过、或者人工删过原始数据）。只标记，
    # 不自动删——上面可能挂着标注，得让人看见再决定
    await _flag_missing_file_samples(db, nas_root)
    # 采样率是后加的字段，存量样本都是空的；空的话推理会按全局默认值处理，
    # 对 8-11 之前那批 16Hz 数据就是错的
    await _backfill_sample_hz(db, nas_root)
    # 缺时长的重探一遍：扫描只处理新 sample_code，已有样本的 video_duration_sec
    # 不会回头补——所以**删掉标注项目重建也没用**，samples 表一行都没动
    await _backfill_video_duration(db, nas_root)
    data_raw_dir = os.path.join(nas_root, settings.data_raw_dir)
    if not os.path.isdir(data_raw_dir):
        # 目录不存在多半是容器没挂 NAS（scheduler 之前就漏挂过），直接报错，
        # 别静悄悄地"扫描完成，新增 0 个"
        raise RuntimeError(f"原始数据目录不存在: {data_raw_dir}（容器是否挂载了 NAS_ROOT？）")
    groups = await asyncio.to_thread(_scan_filesystem, data_raw_dir, nas_root)
    # 先给个粗略估计（按 session 数），下面按 IMU 展开出实际样本数之后会再校正一次，
    # 避免这中间 tick() 拿 0 做分母算出奇怪的剩余时间
    _progress.total_groups = len(groups)

    # 先过滤出结构完整、且还没写文件级候选路径的候选样本（不查库，纯内存判断）。
    # 一个 session（同一批固定摄像头视频）下每个 IMU 编号各产出一个样本，
    # 都指向同一份视频，样本编号一律带 _imu{N} 后缀。之前是"只有 1 个 IMU 时
    # 沿用 session_key 本身"，结果编号取决于扫描那一刻目录里有几份 CSV——
    # 文件还在往 NAS 拷的时候扫到 1 份就叫 multicam_xxx，等其它 IMU 的 CSV
    # 到了再扫又叫 multicam_xxx_imu2/3/4，同一批数据两套命名，看着像脏数据。
    # 历史上没后缀的样本由 alembic 迁移 c7e2f1a9b3d4 统一改名。
    candidates: dict[str, dict] = {}
    all_candidate_paths: set[str] = set()
    for session_key, g in groups.items():
        videos, csvs = g["videos"], g["csvs"]
        # 只要求 cam1。狗场是一间一狗一摄像头，一只狗的样本天生只有一路视频；
        # 要求两路的话那批数据一条都进不来，而那正是接下来主要的数据来源。
        if not session_has_video(g):
            _progress.detail.append(f"跳过 {session_key}：一路视频都没有" if not videos else f"跳过 {session_key}：没有 cam1")
            _progress.processed += 1
            _progress.tick()
            continue
        if not csvs:
            _progress.detail.append(f"跳过 {session_key}：找不到IMU CSV")
            _progress.processed += 1
            _progress.tick()
            continue
        # 每只狗该看哪几路画面。
        #
        # 原来是所有样本共用 videos 里的 cam1/cam2/cam3——那是按影棚来的：一个大
        # 空间几路固定摄像头，哪路都可能拍到哪只狗，共用是对的。
        # 可狗场是一间一狗一摄像头，共用的结果是每只狗都配上 cam1/cam2/cam3，
        # 也就是小白、柯基、小金毛三个房间的画面：旺财的样本里一帧旺财都没有，
        # 而天花板那路（cam7）因为不在 (1,2,3) 里，一次都不会出现。
        # 这种错不会报警——视频能播、任务能开，只是画面里的狗不是这只。
        #
        # 文件名里本来就带着配对关系（_camN_imuM），按它分就对了。
        # 但只对带站点后缀的狗场目录生效（见 _PAIRED_SITE_SUFFIXES）——影棚和所有
        # 旧数据仍然走共用那条路，之前认出来的样本一个都不会变。
        videos_by_imu = g.get("videos_by_imu") or {}
        paired_site = bool(g.get("paired_site")) and bool(videos_by_imu)

        # 哪几路是真·公用，见 genuinely_shared_cams（抽出去是为了能直接测——
        # 这段判断错了不报错，只是每只狗多出一路别人/空房间的画面）
        shared_videos = genuinely_shared_cams(g)

        shared_cams = {c: videos[c] for c in (1, 2, 3) if c in videos}

        def _cams_for(imu_idx: int) -> dict[int, str]:
            return cams_for_imu(g, imu_idx, shared_cams, shared_videos)

        imu_items = sorted(csvs.items())
        for imu_idx, csv_info in imu_items:
            csv_rel = csv_info["path"]
            sample_code = f"{session_key}_imu{imu_idx}"
            cam_paths = _cams_for(imu_idx)
            if not cam_paths:
                _progress.detail.append(f"跳过 {sample_code}：这个 IMU 没有配对的视频")
                continue
            candidates[sample_code] = {
                "cam_paths": cam_paths,
                "csv_rel": csv_rel,
                "dog_code": csv_info["dog_code"],
                # 配对站点的挂法是文件名定死的，修复时可以按算出来的那份对齐
                "paired": paired_site,
            }
            all_candidate_paths.update(cam_paths.values())
            all_candidate_paths.add(csv_rel)

    _progress.total_groups = len(candidates) + _progress.processed

    if not candidates:
        return

    # 一次性批量查询已存在的 sample_code / media_files，避免每个session单独往返数据库
    existing_codes = await _scalars_in_chunks(db, Sample.sample_code, candidates.keys())
    existing_media_paths = await _scalars_in_chunks(db, MediaFile.relative_path, all_candidate_paths)

    new_session_keys = [k for k in candidates if k not in existing_codes]
    _progress.skipped_existing += len(candidates) - len(new_session_keys)
    _progress.processed += len(candidates) - len(new_session_keys)
    _progress.tick()

    await _repair_sample_cam_paths(db, nas_root, candidates, existing_codes, existing_media_paths)

    # 这批新样本里出现的 dog 编号解析成 dog_id：没见过的编号自动建档（只有
    # 编号，名字/品种之类的信息留到管理页面再补）。没带 dog 编号的样本
    # （现在还是大多数）不受影响，dog_id 留空。
    dog_codes = {candidates[k]["dog_code"] for k in new_session_keys if candidates[k]["dog_code"]}
    dog_id_by_code: dict[str, int] = {}
    if dog_codes:
        existing_dogs = (
            await db.execute(select(Dog.id, Dog.dog_code).where(Dog.dog_code.in_(dog_codes)))
        ).all()
        dog_id_by_code = {code: did for did, code in existing_dogs}
        for code in dog_codes - dog_id_by_code.keys():
            dog = Dog(dog_code=code)
            db.add(dog)
            await db.flush()
            dog_id_by_code[code] = dog.id
        await db.commit()

    # 并发探测（ffprobe/csv行数/文件大小），限流避免一下起几千个ffmpeg进程
    semaphore = asyncio.Semaphore(_PROBE_CONCURRENCY)

    async def probe_one(session_key: str) -> tuple[str, dict]:
        async with semaphore:
            info = candidates[session_key]
            result = await asyncio.to_thread(_probe_group_sync, nas_root, info["cam_paths"], info["csv_rel"])
            return session_key, result

    for coro in asyncio.as_completed([probe_one(k) for k in new_session_keys]):
        session_key, result = await coro
        info = candidates[session_key]
        cam_paths, csv_rel = info["cam_paths"], info["csv_rel"]
        probe, row_count, total_size, missing = result["probe"], result["row_count"], result["total_size"], result["missing"]
        sample_hz = result.get("sample_hz")

        # 三路都探不出时长的话**说出来**。原来是默默建一个 video_duration_sec
        # 为空的样本，界面上 `08:00:14 ~ ?`、总时长 `-`，而且 skin_link_service
        # 要靠这个字段算时间跨度，缺了就会悄悄从一部分分析里掉出去。
        if result.get("probe_fail"):
            _progress.detail.append(
                f"{session_key}：视频时长探不出来（{result['probe_fail']}）——"
                f"样本照建，之后可以跑 backfill_video_probe 重探")

        # 空 CSV 不建样本：文件建出来了但一行数据都没写（采集起来就断了之类），
        # 建了也只是个打开就报错、算不出任何指标的空壳，还得手动去删。
        # 不建的话下次扫描会重新看到它——如果那时它已经写进数据了，自然就补上；
        # 一直是空的就一直跳过。row_count 为 None 是探测失败，不能当空处理。
        if row_count == 0:
            _progress.detail.append(f"跳过 {session_key}：CSV 没有数据行")
            _progress.skipped_existing += 1
            _progress.processed += 1
            _progress.tick()
            continue

        dog_code = info["dog_code"]
        sample = Sample(
            sample_code=session_key,
            dog_id=dog_id_by_code.get(dog_code) if dog_code else None,
            session_date=_parse_session_date(session_key),
            video_cam1_path=cam_paths[1],
            video_cam2_path=cam_paths.get(2),
            video_cam3_path=cam_paths.get(3),
            imu_csv_path=csv_rel,
            video_duration_sec=probe["duration_sec"] if probe else None,
            video_fps=probe["fps"] if probe else None,
            video_resolution=f"{probe['width']}x{probe['height']}" if probe and probe.get("width") else None,
            imu_row_count=row_count,
            sample_hz=sample_hz,
            total_size_bytes=total_size,
            import_status=ImportStatus.error if missing else ImportStatus.verified,
            import_error=f"缺失文件: {missing}" if missing else None,
            created_by=admin.id,
        )

        # 每个session独立一个SAVEPOINT提交：万一撞了唯一键冲突，只回滚这一个
        # session，不会拖累已经处理完的其他session
        try:
            async with db.begin_nested():
                db.add(sample)
                media_entries = [(p, MediaFileType.raw_video) for p in cam_paths.values()]
                media_entries.append((csv_rel, MediaFileType.raw_imu_csv))
                for rel_path, file_type in media_entries:
                    if rel_path not in existing_media_paths:
                        content_type = "text/csv" if file_type == MediaFileType.raw_imu_csv else "video/mp4"
                        db.add(MediaFile(file_type=file_type, relative_path=rel_path, content_type=content_type))
                        existing_media_paths.add(rel_path)  # 同一批新session可能共享文件，避免重复insert
                await db.flush()
            await db.commit()
        except IntegrityError as exc:
            await db.rollback()
            _progress.detail.append(f"跳过 {session_key}：数据库冲突：{exc.orig}")
            _progress.skipped_existing += 1
            _progress.processed += 1
            _progress.tick()
            continue

        _progress.created += 1
        if missing:
            _progress.errors += 1
        else:
            _progress.verified += 1
        _progress.processed += 1
        _progress.tick()

    # 扫描结束后先自动继承默认机位映射（仅作用于 effective_from 之后且未人工单独纠正的新场次）
    try:
        from app.services import cam_map_service
        cm_res = await cam_map_service.apply_default_to_unmapped(db, site="bolangwang")
        if cm_res.get("applied_sessions"):
            _progress.detail.append(
                f"自动继承默认机位映射：{cm_res['applied_sessions']} 场 / {cm_res['updated_samples']} 份样本"
            )
    except Exception as exc:
        _progress.detail.append(f"自动继承默认机位失败（不影响本次导入）：{exc}")

    # 扫描结束后自动做一次双向跨机视角补挂（博朗旺/狗场：室内 ↔ 户外 cam7）
    try:
        from app.services import shared_cam_service
        res = await shared_cam_service.apply(db)
        if res.get("attached"):
            _progress.detail.append(f"自动双向补挂跨机视角（室内↔户外）：{res['attached']} 份样本")
    except Exception as exc:
        _progress.detail.append(f"自动补挂跨机视角失败（不影响本次导入）：{exc}")

