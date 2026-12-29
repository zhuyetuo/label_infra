import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, Checkbox, InputNumber, Radio, Slider, Space, Tooltip, Typography } from "antd";
import {
  BlockOutlined, CompressOutlined, ExpandOutlined, LockOutlined, PauseCircleOutlined, PlayCircleOutlined, QuestionCircleOutlined, StepBackwardOutlined,
  StepForwardOutlined, UnlockOutlined,
} from "@ant-design/icons";
import type { TimeBus } from "@/utils/timeBus";
import { NIGHT_VISION } from "@/config/features";
import { getSavedHeight, saveHeight } from "@/utils/persistedSize";

const FLOAT_KEY = "video-float-cfg";

const VIDEO_HEIGHT_KEY = "smart-label:video-area-height";

const BLANK_BADGE: React.CSSProperties = {
  marginLeft: 4, padding: "0 4px", borderRadius: 3, fontSize: 11, lineHeight: "16px",
  background: "rgba(207,19,34,.9)", color: "#fff", fontWeight: 600, pointerEvents: "auto",
};

interface VideoSrc {
  label: string;
  url: string;
  /** 黑屏检测结果的短字（黑屏 / 部分黑 / 读不出）；有值就在视角名旁边标红，点开之前就知道这一路没画面 */
  blank?: string;
  /**
   * 这一路的第 0 秒，在**样本时间轴**上是第几秒（默认 0 = 跟样本同一个原点）。
   *
   * 狗场两台采集机各自开机、落成两个 session，而看全场的那一路（cam7）只属于
   * 其中一台。把它挂给另一台录的样本时，两边的原点差着几秒到几十分钟
   * （实测 −0.3 秒 ~ +1611 秒）。不换算的话，第二路放的是十几分钟之外的画面，
   * 而且界面上完全看不出来——人只会以为"公共区画面里这只狗没干这个事"。
   */
  offsetSec?: number;
}

interface Props {
  videos: VideoSrc[];
  bus: TimeBus;
  fps?: number | null;
  /** 撑满可用高度（标注工作台全屏时用），默认按 45vh 封顶（预览弹窗用） */
  fill?: boolean;
  /** 传入后，播放速度/帧号那行控件改成 portal 到这个节点里（跟弹窗标题拼一行），不再占视频上方的位置 */
  controlsPortalTarget?: HTMLElement | null;
  /**
   * 视频区宽度被外部 CSS 收窄时用（比如波形展开全部时），让视频区按算出来的
   * 高度收缩，而不是占满整个可用高度——不然算出来的画面明明变矮了，
   * 外层容器却还占着原来一整份 flex:1 的高度，中间露一大块空白。
   */
  shrinkToFit?: boolean;
  /**
   * 每一路一个"这一刻画面里有哪些框"的函数（跟 videos 一一对应，没有就 null）：
   * 返回 [x, y, w, h, conf]（归一化）的数组。画面扫描的狗框就是从这里叠上去的，
   * 复查"这段到底有没有狗"不用再重扫。框跟着缩放/平移一起动。
   */
  overlays?: (((timeSec: number) => number[][] | null) | null)[];
  /** 每一路固定不动的形状（公用机位里各单间的区域），虚线画、带名字 */
  statics?: ({ label: string; x: number; y: number; w: number; h: number }[] | null)[];
  /** 全屏放大画面时，叠加在底部半透明可拖拽浮动框里的 IMU 波形 */
  renderFullscreenImu?: (opts: { fullRange: boolean; allChannels: boolean }) => ReactNode;
}

// 三路视频完全对等，没有"主控"概念：任意一路播放/暂停/拖拽进度条/调速，
// 都会同步给另外两路，并联动 IMU 曲线的竖线标记。
//
// 防"同步死循环"用的是一个时间窗口而不是布尔开关：程序化 seek/play/pause 之后，
// 浏览器的 seeked/play/pause 事件是异步补发的，等事件到的时候同步布尔早已经
// 复位，三路各自把对方的程序化动作当成"用户操作"再同步回去，一次跳转会引发
// 好几轮互相 seek——每次 seek 都要重新解码一小段，表现就是跳转/循环之后
// 三路视频播一下停一下来回抖。改成"程序化动作之后 SUPPRESS_MS 内到的事件
// 一律当作程序化的"就没有这个问题。
const DRIFT_TOLERANCE_SEC = 0.1;
// 漂移超过这个值才硬 seek；以内用临时微调倍速追上去，画面不会顿
const DRIFT_HARD_SEEK_SEC = 0.6;
const SUPPRESS_MS = 400;
const SPEED_OPTIONS = [0.25, 0.5, 1, 1.5, 2, 4, 8, 16];
// 实测三路 720p 同播在 10x 时丢帧率 ~24%（getVideoPlaybackQuality 量出来的），
// 是浏览器解码吞吐跟不上，不是代码问题，前端修不了。先把上限收到解码顶得住的
// 范围，比瞎放开到卡顿强。
const MAX_SPEED = 16;
const SPEED_KEY = "smart-label:video-speed";
// 夜视增强：夜里那几路黑得看不出狗在干嘛。
//
// **按这一帧的实际直方图自动拉伸，不用固定倍数。** 固定倍数（brightness(2.8)）
// 实测直接过曝：原画均值 20，开「中」冲到 194~206，整片发白、噪点满屏——
// 看不清不是因为提得不够，是提过头把亮部全顶到 255 糊成一片了。而且每一路的
// 暗法不一样，一个倍数不可能都合适。
//
// 做法：量出这一帧真正用到的那一小段（低分位~高分位），把它铺满 0~255。
// 档位控制的是"铺多满"：弱只铺到六成，强铺满——铺得越满，噪点也越明显。
const NIGHT_LEVELS = [
  { key: 0, label: "关", lo: 0, hi: 0, fill: 0 },
  { key: 1, label: "弱", lo: 0.05, hi: 0.98, fill: 0.6 },
  { key: 2, label: "中", lo: 0.02, hi: 0.99, fill: 0.8 },
  { key: 3, label: "强", lo: 0.01, hi: 0.995, fill: 1.0 },
] as const;

// 放大倍数的上限。全黑画面（贴着噪声底）的低高分位几乎重合，不封顶的话
// 斜率会冲到几十倍，把纯噪声放成雪花——那不是"看清了"，是看着像有东西
const MAX_GAIN = 10;

// 原生控制条大概这么高。夜视画布把这一条留空，不然进度条被盖住就拖不了了
const CONTROLS_STRIP = 48;

const ZOOM_MIN = 1;
const ZOOM_MAX = 8;

interface ZoomState {
  scale: number;
  tx: number;
  ty: number;
}

export default function SyncedVideoGroup({ videos, bus, fps, fill, controlsPortalTarget, shrinkToFit, overlays, statics, renderFullscreenImu }: Props) {
  const overlayRefs = useRef<(HTMLCanvasElement | null)[]>([]);
  // 夜视用的画布：把视频逐帧画上去、顺手提亮，盖在原视频上面
  const nightRefs = useRef<(HTMLCanvasElement | null)[]>([]);
  const overlaysRef = useRef(overlays);
  overlaysRef.current = overlays;
  const staticsRef = useRef(statics);
  staticsRef.current = statics;
  // 每一路的时间偏移（秒）。下面所有跟时间有关的地方都分两种时间：
  //   元素时间 video.currentTime —— 这一路自己的
  //   样本时间 = 元素时间 + 偏移 —— 波形、片段、循环区间、bus 上跑的都是它
  const offsetsRef = useRef<number[]>([]);
  offsetsRef.current = videos.map((v) => v.offsetSec ?? 0);
  const offAt = (i: number) => offsetsRef.current[i] ?? 0;

  // 叠框：每一路在 timeupdate / seeked 时重画一次。框是归一化坐标，要先算出画面在
  // <video> 元素里实际占的那块（object-fit: contain 会留黑边），再把 video 的缩放/平移
  // transform 原样抄给 canvas，放大拖动时框才跟得上
  useEffect(() => {
    const cleanups: (() => void)[] = [];
    refs.current.forEach((video, i) => {
      const canvas = overlayRefs.current[i];
      if (!video || !canvas) return;
      const draw = () => {
        const fn = overlaysRef.current?.[i];
        const w = video.clientWidth;
        const h = video.clientHeight;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        canvas.style.transform = video.style.transform;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.clearRect(0, 0, w, h);
        if (!video.videoWidth || !video.videoHeight) return;
        const scale = Math.min(w / video.videoWidth, h / video.videoHeight);
        const cw = video.videoWidth * scale;
        const ch = video.videoHeight * scale;
        const ox = (w - cw) / 2;
        const oy = (h - ch) / 2;
        const shapes = staticsRef.current?.[i];
        if (shapes?.length) {
          ctx.save();
          ctx.setLineDash([6, 4]);
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = "rgba(255,255,255,0.85)";
          ctx.fillStyle = "rgba(255,255,255,0.85)";
          ctx.font = "12px sans-serif";
          for (const sh of shapes) {
            ctx.strokeRect(ox + sh.x * cw, oy + sh.y * ch, sh.w * cw, sh.h * ch);
            ctx.fillText(sh.label, ox + sh.x * cw + 4, oy + sh.y * ch + 14);
          }
          ctx.restore();
        }
        // overlays 是按**样本时间**给的（扫描结果存的就是样本时间轴）
        const boxes = fn ? fn(video.currentTime + offAt(i)) : null;
        if (!boxes || !boxes.length) return;
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#52c41a";
        ctx.fillStyle = "#52c41a";
        ctx.font = "12px sans-serif";
        for (const b of boxes) {
          const [x, y, bw, bh, conf] = b;
          const px = ox + x * cw;
          const py = oy + y * ch;
          ctx.strokeRect(px, py, bw * cw, bh * ch);
          if (conf != null) ctx.fillText(`狗 ${Math.round(conf * 100)}%`, px + 3, Math.max(12, py - 3));
        }
      };
      video.addEventListener("timeupdate", draw);
      video.addEventListener("seeked", draw);
      video.addEventListener("loadedmetadata", draw);
      const ro = new ResizeObserver(draw);
      ro.observe(video);
      draw();
      cleanups.push(() => {
        video.removeEventListener("timeupdate", draw);
        video.removeEventListener("seeked", draw);
        video.removeEventListener("loadedmetadata", draw);
        ro.disconnect();
      });
    });
    return () => cleanups.forEach((c) => c());
  }, [videos]);
  const refs = useRef<(HTMLVideoElement | null)[]>([]);
  const wrapperRefs = useRef<(HTMLDivElement | null)[]>([]);
  const rowRef = useRef<HTMLDivElement | null>(null);

  // ── 单路画面全屏 + 半透明可拖拽 IMU 浮动框（退出全屏自动一并退出）──
  const [fsIdx, setFsIdx] = useState<number | null>(null);
  const fsPendingIdxRef = useRef<number>(0);
  const [fsHud, setFsHud] = useState({
    x: 80, y: 520, w: 840, opacity: 0.65, collapsed: false,
    fullRange: false, allChannels: false,
  });
  const [fsNowSec, setFsNowSec] = useState(0);
  const [fsDurSec, setFsDurSec] = useState(0);
  const fsScrubbingRef = useRef(false);

  // 全屏时实时同步底部进度条的当前时间与总时长
  useEffect(() => {
    if (fsIdx == null) return;
    const v = refs.current[fsIdx];
    const off = offAt(fsIdx);
    const updateDur = () => {
      if (v && Number.isFinite(v.duration) && v.duration > 0) {
        setFsDurSec(v.duration + off);
      }
    };
    updateDur();
    if (v) setFsNowSec(v.currentTime + off);
    let lastUi = 0;
    const offTime = bus.onTime((sec) => {
      if (fsScrubbingRef.current) return;
      const now = Date.now();
      if (now - lastUi >= 80) {
        lastUi = now;
        setFsNowSec(sec);
        updateDur();
      }
    });
    return () => offTime();
  }, [fsIdx, bus]);

  const fmtClock = (sec: number) => {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
      : `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  };

  const startFsScrub = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const track = e.currentTarget;
    const dur = fsDurSec;
    if (dur <= 0) return;
    fsScrubbingRef.current = true;
    const seekAt = (clientX: number) => {
      const rect = track.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      const target = pct * dur;
      setFsNowSec(target);
      bus.seek(target);
    };
    seekAt(e.clientX);
    const onMove = (ev: MouseEvent) => seekAt(ev.clientX);
    const onUp = () => {
      fsScrubbingRef.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };
  useEffect(() => {
    const onFsChange = () => {
      const el = document.fullscreenElement;
      if (!el) {
        setFsIdx(null);
        return;
      }
      if (el === rowRef.current) {
        setFsIdx(fsPendingIdxRef.current);
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 720;
        const w = Math.min(860, Math.max(460, vw - 80));
        setFsHud((prev) => ({
          ...prev,
          w,
          x: Math.max(20, Math.round((vw - w) / 2)),
          y: Math.max(40, vh - 235),
        }));
        return;
      }
      // 若浏览器原生把 <video> 本身全屏了，立刻切回外层 rowRef 全屏，确保浮动框和视角切换条能叠在上面
      const vIdx = refs.current.findIndex((v) => v === el);
      if (vIdx >= 0 && rowRef.current) {
        fsPendingIdxRef.current = vIdx;
        document.exitFullscreen().then(() => {
          rowRef.current?.requestFullscreen().catch(() => {});
        }).catch(() => {});
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleCamFullscreen = (i: number) => {
    const target = rowRef.current;
    if (!target) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      fsPendingIdxRef.current = i;
      target.requestFullscreen().catch(() => {});
    }
  };

  const switchFullscreenCam = (j: number) => {
    if (j === fsIdx || !videos[j]) return;
    fsPendingIdxRef.current = j;
    setFsIdx(j);
  };

  const startFsHudDrag = (e: React.MouseEvent, mode: "move" | "resize") => {
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX;
    const sy = e.clientY;
    const init = { ...fsHud };
    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - sx;
      const dy = ev.clientY - sy;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      if (mode === "move") {
        setFsHud((p) => ({
          ...p,
          x: Math.max(8, Math.min(vw - 160, init.x + dx)),
          y: Math.max(8, Math.min(vh - 60, init.y + dy)),
        }));
      } else {
        setFsHud((p) => ({
          ...p,
          w: Math.max(380, Math.min(vw - init.x - 12, init.w + dx)),
        }));
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };
  // 程序化操作的抑制截止时间（performance.now()），见文件顶部说明
  const suppressUntil = useRef(0);
  const markProgrammatic = (ms = SUPPRESS_MS) => {
    suppressUntil.current = Math.max(suppressUntil.current, performance.now() + ms);
  };
  const isSuppressed = () => performance.now() < suppressUntil.current;
  // 播放/暂停的同步不用时间窗口，改成"逐个登记预期"：我们自己对某一路调 play()/pause()
  // 之前先记一笔，等它的 play/pause 事件来了对得上就吞掉；对不上的才是用户点了原生
  // 控制条，这时才去带动其它两路。时间窗口那套要么漏（漂移校正一直在刷窗口，用户的
  // 暂停被吞）要么多（seek 后的自动续播和用户暂停互相触发，三路来回播放/暂停停不下来）。
  // 每路一个先进先出的队列，而不是单个槽位：seek 续播是"pause 紧接着 play"，事件
  // 是异步到的，单槽位会被后一次覆盖，前一个事件到了对不上就被当成用户操作，
  // 三路就开始互相带着播放/暂停。
  const expectedRef = useRef(new WeakMap<HTMLVideoElement, ("play" | "pause")[]>());
  const pushExpected = (v: HTMLVideoElement, kind: "play" | "pause") => {
    const q = expectedRef.current.get(v) ?? [];
    q.push(kind);
    expectedRef.current.set(v, q);
  };
  const progPlay = (v: HTMLVideoElement) => {
    if (!v.paused) return;
    pushExpected(v, "play");
    v.play().catch(() => {
      // play() 被打断（比如紧接着 pause 了）就不会有 play 事件，把这条预期撤掉
      const q = expectedRef.current.get(v);
      const i = q?.indexOf("play") ?? -1;
      if (q && i >= 0) q.splice(i, 1);
    });
  };
  const progPause = (v: HTMLVideoElement) => {
    if (v.paused) return;
    pushExpected(v, "pause");
    v.pause();
  };
  /** 事件是不是我们自己触发的：是就消费掉并返回 true */
  const consumeExpected = (v: HTMLVideoElement, kind: "play" | "pause") => {
    const q = expectedRef.current.get(v);
    if (!q || q[0] !== kind) return false;
    q.shift();
    return true;
  };
  // 播放速度记在浏览器里：挑长片段时一直开着 4x / 5x，每开一个任务都要重新点太麻烦
  const [speed, setSpeedState] = useState(() => {
    try {
      const v = Number(localStorage.getItem(SPEED_KEY));
      return v >= 0.25 && v <= MAX_SPEED ? v : 1;
    } catch {
      return 1;
    }
  });
  const speedRef = useRef(speed);
  const setSpeed = (v: number) => {
    speedRef.current = v;
    setSpeedState(v);
    try { localStorage.setItem(SPEED_KEY, String(v)); } catch { /* ignore */ }
  };
  // 视频换了 / 刚加载：按记住的速度来（换源时浏览器会把 playbackRate 重置成 defaultPlaybackRate）
  useEffect(() => {
    const cleanups: (() => void)[] = [];
    for (const v of refs.current) {
      if (!v) continue;
      const apply = () => {
        v.defaultPlaybackRate = speedRef.current;
        if (v.playbackRate !== speedRef.current) v.playbackRate = speedRef.current;
      };
      apply();
      v.addEventListener("loadedmetadata", apply);
      cleanups.push(() => v.removeEventListener("loadedmetadata", apply));
    }
    return () => cleanups.forEach((fn) => fn());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videos]);
  const [frame, setFrame] = useState(0);
  // 总的播放状态（以第一路为准），给总播放/暂停按钮显示用
  const [playing, setPlaying] = useState(false);
  useEffect(() => { bus?.reportPlaying(playing); }, [bus, playing]);
  // 夜视增强档位。记在这一屏里就行——不同任务的素材亮度差很多，
  // 记到 localStorage 反而会让人打开一个本来就亮的视频看到一片惨白
  const [night, setNight] = useState(0);
  // 这一帧实际量到的亮度范围和放大倍数。摆出来是为了能判断"看不清"是哪一种：
  // 拉到 10× 还是一片噪点 = 这一路夜间根本没拍到东西，该去补红外补光
  const [nightInfo, setNightInfo] = useState("");
  // 多帧平均降噪。噪声每帧随机、画面基本不动，平均几帧信噪比按 √N 涨，
  // **一个像素都不编造**——这是低光里唯一物理上站得住的"增强"。
  // 代价是狗一动就拖影，所以做成开关让人自己决定：看静止姿态时开，看动作时关
  const [denoise, setDenoise] = useState(false);
  // 夜视：**把视频逐帧画到 canvas 上提亮**，不再走 CSS。
  //
  // CSS 那条路试了五次，每次都拿录屏逐帧量过（档位切换也从工具条上解析出来
  // 确认过确实切了）：
  //
  //   filter: url(#svg-gamma) 挂在 <video> 上     → 无效（均值 20/255 纹丝不动）
  //   filter: brightness() 写在 React style prop  → 无效
  //   filter: brightness() 直接写 el.style        → 无效
  //   同一句加在外层 wrapper 上                   → 画面**全黑**（19 → 0.0）
  //   透明层 backdrop-filter                      → 无效
  //
  // 这个浏览器把 <video> 当独立合成层：挂在它身上的滤镜被忽略，挂在祖先上会把
  // 合成搞崩，backdrop 也取不到它的像素。CSS 这条路是堵死的。
  //
  // canvas 2D 的 ctx.filter 不经过那套合成，画什么就是什么——代价是每帧要
  // drawImage 一次，所以只在开着夜视时才跑这个循环。
  useEffect(() => {
    const lv = NIGHT_LEVELS[night];
    if (!lv || !lv.fill) {
      for (const c of nightRefs.current) {
        if (c) c.getContext("2d")?.clearRect(0, 0, c.width, c.height);
      }
      setNightInfo("");
      return;
    }
    let raf = 0;
    let frames = 0;
    // 量直方图用的小画布：64x36 足够看出这一帧用到了哪一段亮度，
    // 而全尺寸 getImageData 每帧跑一次太贵
    const probe = document.createElement("canvas");
    probe.width = 64;
    probe.height = 36;
    const pctx = probe.getContext("2d", { willReadFrequently: true });
    // 每一路各自的拉伸参数，量一次用一阵子——场景不会每帧突变，
    // 每帧都重算反而会让画面亮度抖
    const tone: { k: number; c: number; lo: number; hi: number }[] = [];
    // 多帧平均用的累积画布（每一路一张）。用指数滑动平均：每帧以 alpha 的
    // 透明度盖上去，等价于平均最近 1/alpha 帧，而且不用存一堆历史帧
    const acc: (HTMLCanvasElement | null)[] = [];
    const ALPHA = 0.18;          // ≈ 平均 5~6 帧，信噪比约 ×2.4

    const measure = (video: HTMLVideoElement, i: number) => {
      if (!pctx) return;
      pctx.drawImage(video, 0, 0, probe.width, probe.height);
      const d = pctx.getImageData(0, 0, probe.width, probe.height).data;
      const hist = new Array(256).fill(0);
      for (let p = 0; p < d.length; p += 4) {
        hist[(d[p] * 0.299 + d[p + 1] * 0.587 + d[p + 2] * 0.114) | 0]++;
      }
      const total = d.length / 4;
      const at = (q: number) => {
        let acc = 0;
        for (let v = 0; v < 256; v++) {
          acc += hist[v];
          if (acc >= total * q) return v;
        }
        return 255;
      };
      const lo = at(lv.lo);
      const hi = Math.max(lo + 1, at(lv.hi));
      // 把 [lo, hi] 铺到 [0, 255*fill]。用 brightness→contrast 两步凑出这条直线：
      //   brightness(k) 先乘，contrast(c) 再绕 0.5 缩放
      //   out = in*k*c + 0.5(1-c)，要它等于 (in - lo/255) * slope
      const slope = Math.min(MAX_GAIN, (255 * lv.fill) / (hi - lo));
      const c = Math.max(0.01, 1 + (2 * lo * slope) / 255);
      tone[i] = { k: slope / c, c, lo, hi };
    };

    const tick = () => {
      refs.current.forEach((video, i) => {
        const canvas = nightRefs.current[i];
        if (!video || !canvas || !video.videoWidth) return;
        const w = video.clientWidth;
        const h = video.clientHeight;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        // 缩放/平移照抄给画布，放大拖动时画面跟得上（跟框叠层同一套）
        canvas.style.transform = video.style.transform;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.clearRect(0, 0, w, h);
        // object-fit: contain 会留黑边，画到同一块位置才不会错位
        const scale = Math.min(w / video.videoWidth, h / video.videoHeight);
        const cw = video.videoWidth * scale;
        const ch = video.videoHeight * scale;
        // 降噪：先把原始帧累到一张画布上（指数滑动平均），再拿它去做拉伸。
        // 顺序很重要——先平均后拉伸，噪声才是被压下去的那个；反过来是把
        // 放大后的噪声再平均，白折腾
        let src: CanvasImageSource = video;
        if (denoise) {
          let a = acc[i];
          if (!a || a.width !== video.videoWidth) {
            a = document.createElement("canvas");
            a.width = video.videoWidth;
            a.height = video.videoHeight;
            acc[i] = a;
            a.getContext("2d")?.drawImage(video, 0, 0);
          }
          const actx = a.getContext("2d");
          if (actx) {
            actx.globalAlpha = ALPHA;
            actx.drawImage(video, 0, 0, a.width, a.height);
            actx.globalAlpha = 1;
            src = a;
          }
        } else {
          acc[i] = null;
        }
        // 每 20 帧量一次，其余帧沿用上次的参数
        if (!tone[i] || frames % 20 === 0) measure(video, i);
        const t = tone[i];
        if (t) {
          ctx.filter = `brightness(${t.k.toFixed(3)}) contrast(${t.c.toFixed(3)})`;
          // 第一路的实测值摆到工具条上：看不清时靠它判断是"还能再拉"还是
          // "已经拉到顶、下面全是噪点"
          if (i === 0) setNightInfo(`原片只用到 ${t.lo}~${t.hi}，放大 ${(t.k * t.c).toFixed(1)}×`);
        }
        ctx.drawImage(src, (w - cw) / 2, (h - ch) / 2, cw, ch);
        ctx.filter = "none";
        // 底下这一条留空：原生控制条就画在那儿，盖住了就没法拖进度条了
        ctx.clearRect(0, h - CONTROLS_STRIP, w, CONTROLS_STRIP);
      });
      frames++;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [night, denoise, videos]);
  const [totalFrames, setTotalFrames] = useState<number | null>(null);
  // 每路画面的宽高比，用来按比例分配每列宽度（宽高比大的分到更宽的列），
  // 这样每路都能等高、完整显示（不裁不留黑边），比直接三等分更能利用屏幕——
  // 摄像头本来就不是同一个画幅，三等分要么裁掉画面要么留黑边。
  const [aspects, setAspects] = useState<Record<number, number>>({});
  // 整行容器的实际像素尺寸，用来精确算出每路视频的像素宽高（而不是靠 flex/百分比
  // 隐式推导）——CSS 那套在高度不确定的祖先链上会算不出正确的 max-height，
  // 直接量像素、按算好的宽高铺，才能保证画面绝对完整，一点都不裁。
  const [rowSize, setRowSize] = useState({ w: 0, h: 0 });
  const [hoverVidIdx, setHoverVidIdx] = useState<number | null>(null);
  // 三路视频是一个整体区域，手动拖高度就在这块区域里调整，三路视频跟着自适应
  // （靠上面 rowSize 的 ResizeObserver 自动重算宽高，不用额外写联动逻辑）。
  // null = 沿用默认的自动铺满高度，拖过一次之后才切换成固定高度。拖过的高度记
  // 到 localStorage，下次打开别的任务还是这个高度，不用每次重新拖。
  const [customHeight, setCustomHeightState] = useState<number | null>(() => (fill ? getSavedHeight(VIDEO_HEIGHT_KEY) : null));
  // ── 窗口化：画面从页面里拿出来，变成能拖、能改大小、能锁住位置的浮窗 ──
  // 只是同一组 DOM 换成 position:fixed，<video> 不重建，播放进度、循环都不断。
  // 位置 / 大小 / 开没开都记在 localStorage，下次打开任务还是那样
  // gap：画面浮出去之后，页面顶上留多高的空位（下面的波形 / 片段列表整体往下挪），
  // 浮窗和波形小窗可以放在这块空位上，不挡工作栏
  // solo：浮窗里只看哪一路（按这一路的名字记，任务换了、那一路不在就回到全部）
  type FloatCfg = { on: boolean; left: number; top: number; w: number; h: number; locked: boolean; gap: number; solo?: string | null };
  const [flt, setFltState] = useState<FloatCfg>(() => {
    const d: FloatCfg = { on: false, left: Math.max(0, window.innerWidth - 700), top: 80, w: 640, h: 400, locked: false, gap: 0 };
    try {
      const v = JSON.parse(localStorage.getItem(FLOAT_KEY) || "null");
      if (!v || typeof v !== "object") return d;
      const c = { ...d, ...v } as FloatCfg;
      c.w = Math.min(Math.max(240, c.w), window.innerWidth - 20);
      c.h = Math.min(Math.max(160, c.h), window.innerHeight - 20);
      c.left = Math.min(Math.max(0, c.left), Math.max(0, window.innerWidth - 120));
      c.top = Math.min(Math.max(0, c.top), Math.max(0, window.innerHeight - 60));
      return c;
    } catch {
      return d;
    }
  });
  const floating = !!fill && flt.on;
  // 按机位组合独立记住上次选的视角（例如影棚 视角1/2/3 单独记「视角2」，不被狗场视角覆盖）
  const camSig = videos.map((v) => v.label).join("|");
  const SOLO_MAP_KEY = "smart-label:video-solo-by-cams";
  const [soloMap, setSoloMap] = useState<Record<string, string | null>>(() => {
    try {
      const m = JSON.parse(localStorage.getItem(SOLO_MAP_KEY) || "{}");
      return m && typeof m === "object" ? m : {};
    } catch { return {}; }
  });
  const savedSoloForSig = camSig && camSig in soloMap ? soloMap[camSig] : flt.solo ?? null;
  const pickSolo = (label: string | null) => {
    setFlt({ solo: label });
    if (!camSig) return;
    setSoloMap((prev) => {
      const next = { ...prev, [camSig]: label };
      try { localStorage.setItem(SOLO_MAP_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };
  // 浮窗里只看一路：别的几路照样在后台同步播放（只是不显示），切回「全部」不用重新对时间
  const soloIdx = floating && savedSoloForSig ? videos.findIndex((v) => v.label === savedSoloForSig) : -1;
  const shown = (i: number) => soloIdx < 0 || i === soloIdx;
  const [fltHover, setFltHover] = useState(false);
  const saveFlt = (next: FloatCfg) => {
    try {
      localStorage.setItem(FLOAT_KEY, JSON.stringify(next));
    } catch {
      /* 存不了就算了 */
    }
  };
  const setFlt = (patch: Partial<FloatCfg>) =>
    setFltState((c) => {
      const next = { ...c, ...patch };
      saveFlt(next);
      return next;
    });
  // kind：move = 拖标题栏；n/s/w/e 及组合 = 从那条边 / 角改大小
  const fltDrag = (e: React.MouseEvent, kind: string) => {
    if (flt.locked) return;
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX, sy = e.clientY, c0 = flt;
    let last = c0;
    const move = (ev: MouseEvent) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      let { left, top, w, h } = c0;
      if (kind === "move") {
        left = Math.min(Math.max(0, c0.left + dx), window.innerWidth - 120);
        top = Math.min(Math.max(0, c0.top + dy), window.innerHeight - 40);
      } else {
        if (kind.includes("e")) w = Math.min(Math.max(240, c0.w + dx), window.innerWidth - c0.left);
        if (kind.includes("w")) {
          left = Math.min(Math.max(0, c0.left + dx), c0.left + c0.w - 240);
          w = c0.w + (c0.left - left);
        }
        if (kind.includes("s")) h = Math.min(Math.max(160, c0.h + dy), window.innerHeight - c0.top);
        if (kind.includes("n")) {
          top = Math.min(Math.max(0, c0.top + dy), c0.top + c0.h - 160);
          h = c0.h + (c0.top - top);
        }
      }
      last = { ...c0, left, top, w, h };
      setFltState(last);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      // 保留用户拖出来的任意宽高，不再松手时强行按三路总宽高比压扁
      saveFlt(last);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  // 拖顶上空位的下沿：调这块空位多高。拖的过程只改状态，松手才落盘
  const gapDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const sy = e.clientY, c0 = flt;
    let last = c0;
    const move = (ev: MouseEvent) => {
      last = { ...c0, gap: Math.round(Math.min(Math.max(0, c0.gap + ev.clientY - sy), window.innerHeight - 160)) };
      setFltState(last);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      saveFlt(last);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const setCustomHeight = (h: number | null) => {
    setCustomHeightState(h);
    if (fill) saveHeight(VIDEO_HEIGHT_KEY, h);
  };

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const update = () => setRowSize({ w: row.clientWidth, h: row.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(row);
    return () => ro.disconnect();
  }, [fill]);

  useEffect(() => {
    const all = () => refs.current.filter((v): v is HTMLVideoElement => v != null);
    // 这一路的偏移（秒）。按元素在 refs 里的位置取，跟 videos 一一对应
    const offOf = (v: HTMLVideoElement) => offsetsRef.current[refs.current.indexOf(v)] ?? 0;
    /** 元素时间 → 样本时间 */
    const busOf = (v: HTMLVideoElement) => v.currentTime + offOf(v);
    /** 把这一路跳到样本时间 t（自己负责换算回元素时间） */
    const seekTo = (v: HTMLVideoElement, t: number) => {
      v.currentTime = Math.max(0, t - offOf(v));
    };

    const cleanups: (() => void)[] = [];

    all().forEach((self, idx) => {
      const others = () => all().filter((v) => v !== self);

      const syncOthers = (action: "play" | "pause" | "seek") => {
        markProgrammatic();
        for (const o of others()) {
          // 只有用户真的拖了进度条才把别人也拖过去；play/pause 不碰 currentTime——
          // 三路的 currentTime 本来就按各自帧对齐，天然差零点几帧，按这个差去
          // seek 就是无意义的来回抖，漂移交给下面的定时校正
          // 比的是样本时间：两路偏移不同时，元素时间本来就该差着那个偏移
          if (action === "seek" && Math.abs(busOf(o) - busOf(self)) > 0.15) seekTo(o, busOf(self));
          if (action === "play") progPlay(o);
          if (action === "pause") progPause(o);
        }
      };

      const onPlay = () => {
        if (idx === 0) setPlaying(true);
        if (consumeExpected(self, "play")) return; // 我们自己让它播的，不再往外传
        syncOthers("play");
      };
      const onPause = () => {
        if (idx === 0) setPlaying(false);
        if (consumeExpected(self, "pause")) return;
        // 用户亲手暂停：seek 之后排着的"等 ready 再续播"作废，不然过一会儿又自己播起来
        resumeToken++;
        pendingSeek = null;
        syncOthers("pause");
      };
      const onSeeked = () => {
        if (isSuppressed()) return;
        syncOthers("seek");
      };
      const onTimeUpdate = () => {
        if (isSuppressed()) return;
        // 区间循环：播过终点就跳回起点。只让第一路来判断，其它路会被同步过去，
        // 不然三路各自触发会来回抢着 seek
        const loop = bus.getLoop();
        if (loop && idx === 0 && busOf(self) >= loop.end) {
          bus.seek(loop.start);
          return;
        }
        bus.reportTime(busOf(self));
      };
      const onRateChange = () => {
        if (isSuppressed()) return;
        markProgrammatic();
        for (const o of others()) o.playbackRate = self.playbackRate;
        setSpeed(self.playbackRate);
        bus.reportSpeed(self.playbackRate);
      };

      self.addEventListener("play", onPlay);
      self.addEventListener("pause", onPause);
      self.addEventListener("seeked", onSeeked);
      self.addEventListener("timeupdate", onTimeUpdate);
      self.addEventListener("ratechange", onRateChange);

      cleanups.push(() => {
        self.removeEventListener("play", onPlay);
        self.removeEventListener("pause", onPause);
        self.removeEventListener("seeked", onSeeked);
        self.removeEventListener("timeupdate", onTimeUpdate);
        self.removeEventListener("ratechange", onRateChange);
      });
    });

    // 拖播放头时会以鼠标移动的频率不停发 seek 请求，如果每来一次就直接写
    // currentTime，浏览器的解码请求会排队堆积，画面反而更新得又慢又顿。
    // 这里改成"合并最新目标"：上一次 seek 还没完成就先把目标存起来，
    // 等 seeked 回来立刻跳到最新目标，尽可能快地刷出每一帧。
    let pendingSeek: number | null = null;

    // 程序化跳转走"先暂停 → 三路一起 seek → 等三路都解码好了 → 一起恢复播放"：
    // 直接在播放中 seek，三路各自解码完成的时机不一样，先好的先跑，后面
    // 漂移校正又把它拉回来，肉眼看就是播一下停一下。等齐了再一起播就平了。
    let resumeToken = 0;
    const applyPendingSeek = () => {
      if (pendingSeek == null) return;
      const vids = all();
      const lead = vids[0];
      if (!lead || lead.seeking) return;
      const target = pendingSeek;
      pendingSeek = null;
      const wasPlaying = !lead.paused;
      markProgrammatic();
      for (const v of vids) {
        if (wasPlaying) progPause(v);
        seekTo(v, target);          // target 是样本时间
      }
      bus.reportTime(target);
      if (!wasPlaying) return;

      const token = ++resumeToken;
      const started = performance.now();
      const tryResume = () => {
        if (token !== resumeToken) return; // 又来了新的 seek，这一轮作废
        const ready = vids.every((v) => !v.seeking && v.readyState >= 3);
        // 最多等 1.5s，某一路一直不 ready（比如坏帧）也别永远卡在暂停
        if (!ready && performance.now() - started < 1500) {
          requestAnimationFrame(tryResume);
          return;
        }
        markProgrammatic();
        for (const v of vids) progPlay(v);
      };
      requestAnimationFrame(tryResume);
    };

    bus.setSeekHandler((sec) => {
      pendingSeek = sec;
      applyPendingSeek();
    });

    // 设了循环就自动开始播，不然点"循环"只是跳过去停在起点，还得再点播放；
    // 停止循环则把视频暂停——循环是拿来核对这一段的，停了还往后播就跑出这段了。
    // 终点判断不能只靠 timeupdate（一秒只来四次，0.5s 的片段能冲出去 200ms），
    // 循环期间再用 rAF 逐帧盯着第一路，到点立刻跳回起点。
    let loopRaf: number | null = null;
    const stopLoopRaf = () => {
      if (loopRaf != null) cancelAnimationFrame(loopRaf);
      loopRaf = null;
    };
    const offLoop = bus.onLoopChange((loop) => {
      stopLoopRaf();
      if (!loop) {
        // 循环刚跳回起点那一下是"暂停 -> seek -> 等三路 ready -> 再播"，如果正好
        // 在等 ready 的窗口里点了停止，这里 pause 完，那个延后的"再播"还会把视频
        // 重新放起来。把那一轮作废、pending 的 seek 也丢掉，停止就是真的停。
        resumeToken++;
        pendingSeek = null;
        markProgrammatic();
        for (const v of all()) progPause(v);
        // 保险：某一路的 play() 还在路上、这一刻 paused 还是 true 的话上面会漏掉它，
        // 等它真播起来再补一刀
        setTimeout(() => {
          if (bus.getLoop()) return;
          for (const v of all()) progPause(v);
        }, 300);
        return;
      }
      for (const v of all()) progPlay(v);
      const tick = () => {
        const cur = bus.getLoop();
        if (!cur) return;
        const lead0 = all()[0];
        if (lead0 && !lead0.seeking && busOf(lead0) >= cur.end) {
          // 跳回起点不走 bus.seek：那条路是"暂停 -> seek -> 等 ready -> 再播"，
          // 一两秒的片段每圈都要暂停一次再播，看着就是三路来回闪。播放中直接改
          // currentTime 不会打断播放状态，三路一起改完接着播就行。
          markProgrammatic();
          for (const v of all()) seekTo(v, cur.start);
          bus.reportTime(cur.start);
        }
        loopRaf = requestAnimationFrame(tick);
      };
      loopRaf = requestAnimationFrame(tick);
    });
    cleanups.push(() => {
      stopLoopRaf();
      offLoop();
    });

    const lead = all()[0];
    const onLeadSeeked = () => applyPendingSeek();
    lead?.addEventListener("seeked", onLeadSeeked);
    cleanups.push(() => lead?.removeEventListener("seeked", onLeadSeeked));

    // 波形上的播放头要贴着画面走。timeupdate 一秒只有四次，画面拉大之后
    // 这一下一下的跳变看起来就很滞后；播放期间改成逐帧上报（优先用
    // requestVideoFrameCallback，跟实际呈现的帧对齐；没有就退回 rAF）。
    let followId: number | null = null;
    let followKind: "rvfc" | "raf" = "raf";
    const stopFollow = () => {
      if (followId == null) return;
      const lead0 = all()[0];
      if (followKind === "rvfc" && lead0 && typeof (lead0 as any).cancelVideoFrameCallback === "function") {
        (lead0 as any).cancelVideoFrameCallback(followId);
      } else {
        cancelAnimationFrame(followId);
      }
      followId = null;
    };
    const followFrame = () => {
      followId = null;
      const lead0 = all()[0];
      if (!lead0 || lead0.paused || lead0.ended) return;
      bus.reportTime(busOf(lead0));
      scheduleFollow();
    };
    const scheduleFollow = () => {
      if (followId != null) return;
      const lead0 = all()[0];
      if (!lead0 || lead0.paused || lead0.ended) return;
      if (typeof (lead0 as any).requestVideoFrameCallback === "function") {
        followKind = "rvfc";
        followId = (lead0 as any).requestVideoFrameCallback(followFrame);
      } else {
        followKind = "raf";
        followId = requestAnimationFrame(followFrame);
      }
    };
    const startFollow = () => {
      stopFollow();
      scheduleFollow();
    };
    const onFollowPlay = () => startFollow();
    const onFollowStop = () => stopFollow();
    const onFollowSeeked = () => {
      if (lead && !lead.paused) startFollow();
    };
    lead?.addEventListener("play", onFollowPlay);
    lead?.addEventListener("pause", onFollowStop);
    lead?.addEventListener("ended", onFollowStop);
    lead?.addEventListener("seeked", onFollowSeeked);
    cleanups.push(() => {
      stopFollow();
      lead?.removeEventListener("play", onFollowPlay);
      lead?.removeEventListener("pause", onFollowStop);
      lead?.removeEventListener("ended", onFollowStop);
      lead?.removeEventListener("seeked", onFollowSeeked);
    });

    // 播放中定期做漂移校正，以第一路为基准。容差要跟着倍速放大：容差是"视频时间"，
    // 但三路解码器之间的天然抖动是按"真实时间"发生的——倍速越高，同样一段真实时间
    // 里视频时间流逝得越快，天然抖动换算成视频时间也跟着放大，用固定容差会导致
    // 高倍速时几乎每秒都触发一次强制 seek（这本身就是很明显的卡顿），而不是真的
    // 不同步了。按倍速放大容差，只在真正能感知到的不同步时才纠偏。
    // 校正方式分两档：漂移不大（< DRIFT_HARD_SEEK_SEC）就让落后/超前的那路临时
    // 快/慢 15% 一秒追上去，画面连续不打断；真的差得远才硬 seek。任何一路还在
    // seeking/没解码好的时候不校正——那不是漂移，是还没准备好，这时候去 seek
    // 只会越搞越乱。
    const nudged = new Set<HTMLVideoElement>();
    const driftTimer = setInterval(() => {
      const [lead, ...rest] = all();
      if (!lead || lead.paused || isSuppressed()) return;
      if ([lead, ...rest].some((v) => v.seeking || v.readyState < 3)) return;
      const base = lead.playbackRate;
      const tolerance = DRIFT_TOLERANCE_SEC * Math.max(1, base);
      markProgrammatic();
      for (const v of rest) {
        const drift = busOf(v) - busOf(lead); // >0 超前，<0 落后（按样本时间比）
        if (Math.abs(drift) > DRIFT_HARD_SEEK_SEC) {
          seekTo(v, busOf(lead));
          if (nudged.delete(v)) v.playbackRate = base;
        } else if (Math.abs(drift) > tolerance) {
          v.playbackRate = Math.min(16, Math.max(0.0625, base * (drift > 0 ? 0.85 : 1.15)));
          nudged.add(v);
        } else if (nudged.delete(v)) {
          v.playbackRate = base;
        }
      }
    }, 1000);

    return () => {
      cleanups.forEach((fn) => fn());
      bus.setSeekHandler(null);
      clearInterval(driftTimer);
    };
  }, [videos, bus]);

  // 帧数显示做节流：播放时 bus 上报很频繁，这里每250ms才更新一次输入框，
  // 避免每帧都触发 React 重渲染反而造成新的卡顿。
  useEffect(() => {
    if (!fps) return;
    let lastUpdate = 0;
    let trailing: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = bus.onTime((sec) => {
      const now = performance.now();
      if (now - lastUpdate < 250) {
        // 节流会把中间的值丢掉，补一个"最后一次"的延迟更新，
        // 否则停下来之后帧号会停在上一次节流的旧值上，对不上画面
        if (trailing) clearTimeout(trailing);
        trailing = setTimeout(() => setFrame(Math.round(sec * fps)), 260);
        return;
      }
      lastUpdate = now;
      setFrame(Math.round(sec * fps));
    });
    return () => {
      unsubscribe();
      if (trailing) clearTimeout(trailing);
    };
  }, [bus, fps]);

  useEffect(() => {
    const cleanups: (() => void)[] = [];
    refs.current.forEach((video, i) => {
      if (!video) return;
      const update = () => {
        if (video.videoWidth && video.videoHeight) {
          setAspects((prev) =>
            prev[i] === video.videoWidth / video.videoHeight
              ? prev
              : { ...prev, [i]: video.videoWidth / video.videoHeight }
          );
        }
      };
      update();
      video.addEventListener("loadedmetadata", update);
      cleanups.push(() => video.removeEventListener("loadedmetadata", update));
    });
    return () => cleanups.forEach((fn) => fn());
  }, [videos]);

  // 总帧数从视频元数据的 duration 算出来（duration*fps 四舍五入），不是瞎写的
  useEffect(() => {
    if (!fps) {
      setTotalFrames(null);
      return;
    }
    const video = refs.current[0];
    if (!video) return;
    const update = () => {
      if (video.duration && Number.isFinite(video.duration)) {
        setTotalFrames(Math.round(video.duration * fps));
      }
    };
    update();
    video.addEventListener("loadedmetadata", update);
    return () => video.removeEventListener("loadedmetadata", update);
  }, [videos, fps]);

  // 画面缩放/平移：按住shift+滚轮缩放，按住shift+左键拖拽平移；双击复原。
  // 直接操作DOM的transform，不进React状态，避免拖拽过程中的频繁重渲染。
  useEffect(() => {
    const cleanups: (() => void)[] = [];
    wrapperRefs.current.forEach((wrapper, i) => {
      const video = refs.current[i];
      if (!wrapper || !video) return;

      const state: ZoomState = { scale: 1, tx: 0, ty: 0 };
      // 平移不能把画面拖出框：放大后画面比框大 (scale-1)*框 这么多，左右/上下各最多
      // 挪一半，超过就露底色了
      const clamp = () => {
        const maxX = ((state.scale - 1) * wrapper.clientWidth) / 2;
        const maxY = ((state.scale - 1) * wrapper.clientHeight) / 2;
        state.tx = Math.max(-maxX, Math.min(maxX, state.tx));
        state.ty = Math.max(-maxY, Math.min(maxY, state.ty));
      };
      const apply = (smooth = false) => {
        clamp();
        video.style.transition = smooth ? "transform 0.16s ease-out" : "none";
        video.style.transform = `translate(${state.tx}px, ${state.ty}px) scale(${state.scale})`;
        wrapper.style.cursor = state.scale > ZOOM_MIN ? "zoom-out" : "zoom-in";
      };
      wrapper.style.cursor = "zoom-in";

      let dragging = false;
      let downX = 0;
      let downY = 0;
      let lastX = 0;
      let lastY = 0;
      let moved = false;

      const isControlZone = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target && target.closest("button, a, input, .ant-btn")) return true;
        const rect = wrapper.getBoundingClientRect();
        // 避开底部原生控制栏（44px）和顶部浮窗标题栏（30px）
        if (e.clientY > rect.bottom - 44) return true;
        if (e.clientY < rect.top + 30) return true;
        return false;
      };

      const onWheel = (e: WheelEvent) => {
        if (!e.shiftKey) return;
        e.preventDefault();
        const prevScale = state.scale;
        const next = e.deltaY < 0 ? prevScale * 1.15 : prevScale / 1.15;
        state.scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
        if (state.scale === ZOOM_MIN) {
          state.tx = 0;
          state.ty = 0;
        } else {
          const rect = wrapper.getBoundingClientRect();
          const px = e.clientX - rect.left - rect.width / 2;
          const py = e.clientY - rect.top - rect.height / 2;
          const k = state.scale / prevScale;
          state.tx = px - (px - state.tx) * k;
          state.ty = py - (py - state.ty) * k;
        }
        apply(false);
      };

      // 单击画面任意位置：局部放大 3× 并把点击点移到视野中心；再点一次还原 1×。
      // 放大状态下按住拖动可平移画面（拖动 >5px 不触发还原）
      const onMouseDown = (e: MouseEvent) => {
        if (e.button !== 0 || isControlZone(e)) return;
        downX = e.clientX;
        downY = e.clientY;
        lastX = e.clientX;
        lastY = e.clientY;
        moved = false;
        if (state.scale > ZOOM_MIN) {
          dragging = true;
          wrapper.style.cursor = "grabbing";
          e.preventDefault();
        }
      };
      const onMouseMove = (e: MouseEvent) => {
        if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) moved = true;
        if (!dragging) return;
        state.tx += e.clientX - lastX;
        state.ty += e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        apply(false);
      };
      const onMouseUp = () => {
        if (!dragging) return;
        dragging = false;
        apply(false);
      };
      const onClick = (e: MouseEvent) => {
        if (e.button !== 0 || moved || isControlZone(e)) return;
        // 拦截原生 <video> 单击暂停/播放，专心做局部放大/还原
        e.preventDefault();
        e.stopPropagation();
        if (state.scale <= ZOOM_MIN + 0.05) {
          const rect = wrapper.getBoundingClientRect();
          const px = e.clientX - rect.left - rect.width / 2;
          const py = e.clientY - rect.top - rect.height / 2;
          state.scale = 3;
          state.tx = -px * state.scale;
          state.ty = -py * state.scale;
        } else {
          state.scale = 1;
          state.tx = 0;
          state.ty = 0;
        }
        apply(true);
      };
      const onDblClick = (e: MouseEvent) => {
        if (isControlZone(e)) return;
        state.scale = 1;
        state.tx = 0;
        state.ty = 0;
        apply(true);
      };

      wrapper.addEventListener("wheel", onWheel, { passive: false });
      wrapper.addEventListener("mousedown", onMouseDown);
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
      wrapper.addEventListener("click", onClick, true);
      wrapper.addEventListener("dblclick", onDblClick);

      cleanups.push(() => {
        wrapper.removeEventListener("wheel", onWheel);
        wrapper.removeEventListener("mousedown", onMouseDown);
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        wrapper.removeEventListener("click", onClick, true);
        wrapper.removeEventListener("dblclick", onDblClick);
        video.style.transition = "";
        video.style.transform = "";
        wrapper.style.cursor = "";
      });
    });
    return () => cleanups.forEach((fn) => fn());
  }, [videos]);

  const handleSpeedChange = (rate: number) => {
    setSpeed(rate);
    bus.reportSpeed(rate);
    markProgrammatic();
    const wasPlaying = refs.current.some((v) => v && !v.paused);
    for (const v of refs.current) {
      if (v) {
        v.defaultPlaybackRate = rate;
        v.playbackRate = rate;
      }
    }
    // 播放中途改速率，Chrome 的音画同步管线经常从这一刻开始卡顿，得暂停再播放
    // 才能重新同步——用户手动暂停/播放能验证不卡，这里就直接把这个动作自动做一遍。
    if (wasPlaying) {
      for (const v of refs.current) if (v) progPause(v);
      for (const v of refs.current) if (v) progPlay(v);
    }
  };

  // 拖拽区域底边的把手改高度；双击把手恢复自动铺满。拖的过程只更新状态（不落盘，
  // 不然每次 mousemove 都写 localStorage 太浪费），松手那一刻才存下来。
  const handleResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = rowRef.current?.getBoundingClientRect().height ?? 0;
    const maxHeight = Math.max(240, window.innerHeight - 260);
    let latest = startHeight;
    const onMove = (ev: MouseEvent) => {
      latest = Math.min(maxHeight, Math.max(160, startHeight + (ev.clientY - startY)));
      setCustomHeightState(latest);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (fill) saveHeight(VIDEO_HEIGHT_KEY, latest);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleFrameJump = (value: number | null) => {
    if (value == null || !fps) return;
    setFrame(value);
    bus.seek(value / fps);
  };

  // 按行容器的实际像素宽度 + 各路宽高比，算出一个所有列共用的高度。
  // shrinkToFit（比如波形展开全部、外部把宽度收窄了）时只按宽度推算高度，
  // 让视频区跟着变矮，把空出来的高度让给别的区域；否则再跟可用高度取较小值兜底，
  // 保证不会超出容器——不会裁，最多某一侧留一点空隙。
  const sumAspect = videos.reduce((sum, _v, i) => sum + (shown(i) ? aspects[i] ?? 16 / 9 : 0), 0) || 1;
  const rowHeight =
    rowSize.w <= 0
      ? 0
      : shrinkToFit && !floating
        ? rowSize.w / sumAspect
        : rowSize.h > 0
          ? Math.min(rowSize.h, rowSize.w / sumAspect)
          : 0;

  // 总播放/暂停：三路一起动，不用挨个点每路自己的控制条
  const toggleAll = () => {
    const vids = refs.current.filter((v): v is HTMLVideoElement => v != null);
    if (vids.length === 0) return;
    const anyPlaying = vids.some((v) => !v.paused);
    markProgrammatic();
    for (const v of vids) {
      if (anyPlaying) progPause(v);
      else progPlay(v);
    }
    if (anyPlaying) {
      // 同上：play() 还在路上的那一路这一刻 paused 仍是 true，稍后补一次
      setTimeout(() => {
        for (const v of vids) progPause(v);
      }, 300);
    }
    setPlaying(!anyPlaying);
  };

  const setPlayState = (action: "toggle" | "play" | "pause") => {
    const vids = refs.current.filter((v): v is HTMLVideoElement => v != null);
    if (vids.length === 0) return;
    const anyPlaying = vids.some((v) => !v.paused);
    if (action === "toggle" || (action === "pause") === anyPlaying) toggleAll();
  };

  // 逐帧：先暂停，再按第一路的 currentTime 挪 n 帧（没 fps 就按 1/25 秒）。
  // 停下来找"用哪一帧去检索"时前后一帧一帧地滑
  const stepFrames = (n: number) => {
    const vids = refs.current.filter((v): v is HTMLVideoElement => v != null);
    const lead = vids[0];
    if (!lead) return;
    if (vids.some((v) => !v.paused)) toggleAll();
    const dt = 1 / (fps || 25);
    // bus 上跑的是样本时间，lead.currentTime 是元素时间——差一个偏移
    const target = Math.max(0, lead.currentTime + (offsetsRef.current[0] ?? 0) + n * dt);
    bus.seek(target);
    if (fps) setFrame(Math.round(target * fps));
  };
  const setPlayStateRef = useRef(setPlayState);
  const stepFramesRef = useRef(stepFrames);
  const speedChangeRef = useRef(handleSpeedChange);
  setPlayStateRef.current = setPlayState;
  stepFramesRef.current = stepFrames;
  speedChangeRef.current = handleSpeedChange;
  useEffect(() => {
    bus.setPlayHandler((a) => setPlayStateRef.current(a));
    bus.setStepHandler((n) => stepFramesRef.current(n));
    bus.setSpeedHandler((r) => speedChangeRef.current(r));
    bus.reportSpeed(speedRef.current);
    return () => {
      bus.setPlayHandler(null);
      bus.setStepHandler(null);
      bus.setSpeedHandler(null);
    };
  }, [bus]);

  // 空格 = 总播放/暂停；← → = 上一帧 / 下一帧，按住 Shift 一次 10 帧（焦点在输入框里时不抢）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "BUTTON" || el.isContentEditable)) return;
      if (e.code === "Space") {
        e.preventDefault();
        toggleAll();
      } else if (e.code === "ArrowLeft" || e.code === "ArrowRight") {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        e.preventDefault();
        stepFramesRef.current((e.code === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 10 : 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const speedControls = (
    <Space wrap>
      {fill && (
        <Tooltip title={floating ? "画面放回页面里" : "画面窗口化：变成浮窗，随意拖动、拖边角改大小，可以锁住位置。下面的波形 / 片段列表就有更多地方"}>
          <Button size="small" type={floating ? "primary" : "default"} icon={<BlockOutlined />} onClick={() => {
            // 浮出来时按画面比例定高度，一出来就不带黑边
            const total = videos.reduce((sum, _v, i) => sum + (aspects[i] ?? 16 / 9), 0) || 16 / 9;
            setFlt(flt.on ? { on: false } : { on: true, h: Math.round(Math.min(window.innerHeight - flt.top, flt.w / total)) });
          }}>
            {floating ? "放回" : "窗口化"}
          </Button>
        </Tooltip>
      )}
      <Button
        size="small"
        type="primary"
        icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
        onClick={toggleAll}
        title="三路一起播放/暂停（快捷键：空格）"
      >
        {playing ? "暂停" : "播放"}
      </Button>
      {/* 夜视这一摊默认关掉了（features.ts 里那个开关，原因也写在那儿）：
          实测这几路夜间只有 26 级动态范围，提亮只是把噪声放大，判不出动作。
          代码全留着——想再验就把 NIGHT_VISION 改成 true */}
      {NIGHT_VISION && (
        <>
      {/* 夜里那几路黑得看不见狗在干嘛。这里只调**显示**，不碰原片、不碰标注 */}
      <Tooltip title="夜视增强：把夜里那几路提亮到能看出轮廓。只改显示，不动原片（截图、标注、导出、送模型都还是原片）。提得越狠亮部越容易糊成一片白，所以分档——挑到刚好看得见那一档就行。要是拉到「强」还是一片噪点，说明这一路夜间根本没拍到东西，该去补红外补光">
        <Typography.Text type="secondary">夜视：</Typography.Text>
      </Tooltip>
      <Radio.Group size="small" value={night} onChange={(e) => setNight(e.target.value)}>
        {NIGHT_LEVELS.map((n) => (
          <Radio.Button key={n.key} value={n.key}>
            {n.label}
          </Radio.Button>
        ))}
      </Radio.Group>
      {/* 当前真正写下去的那串滤镜。两版都"看着写了、其实没上去"，光看选中态
          分不出是没生效还是没部署——把实际值摆出来，一眼就知道哪一种 */}
      {night > 0 && (
        <Tooltip title="多帧平均：噪声每帧随机、画面基本不动，平均几帧就能把噪点压下去，信噪比按帧数开方涨。一个像素都不编造。代价是狗一动就拖影——看它趴着在干嘛时开，看动作快慢时关">
          <Checkbox checked={denoise} onChange={(e) => setDenoise(e.target.checked)} style={{ marginLeft: 4 }}>
            降噪
          </Checkbox>
        </Tooltip>
      )}
      {night > 0 && nightInfo && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {nightInfo}
        </Typography.Text>
      )}
        </>
      )}
      <Typography.Text type="secondary">{controlsPortalTarget ? "倍速" : "播放速度："}</Typography.Text>
      <Radio.Group size="small" value={speed} onChange={(e) => handleSpeedChange(e.target.value)}>
        {SPEED_OPTIONS.map((s) => (
          <Radio.Button key={s} value={s}>
            {s}x
          </Radio.Button>
        ))}
      </Radio.Group>
      {/* 上面几档是常用速度，拖动条+输入框用来微调到中间值（比如 0.75x、1.2x），
          按钮点不出来的精细速度用这个，两者数值实时联动 */}
      <Slider
        min={0.25}
        max={MAX_SPEED}
        step={0.05}
        value={speed}
        onChange={handleSpeedChange}
        style={{ width: controlsPortalTarget ? 80 : 140 }}
        tooltip={{ formatter: (v) => `${v}x` }}
      />
      <InputNumber
        size="small"
        min={0.25}
        max={MAX_SPEED}
        step={0.05}
        precision={2}
        value={speed}
        addonAfter="x"
        style={{ width: controlsPortalTarget ? 82 : 100 }}
        onChange={(v) => v != null && handleSpeedChange(v)}
      />
      {!!fps && (
        <>
          <Typography.Text type="secondary" style={{ marginLeft: controlsPortalTarget ? 4 : 12 }}>
            帧：
          </Typography.Text>
          <Tooltip title="上一帧（← 键；Shift+← 一次 10 帧）。会先暂停">
            <Button size="small" icon={<StepBackwardOutlined />} onClick={() => stepFrames(-1)} />
          </Tooltip>
          <InputNumber
            size="small"
            min={0}
            max={totalFrames ?? undefined}
            value={frame}
            style={controlsPortalTarget ? { width: 76 } : undefined}
            onChange={handleFrameJump}
          />
          <Tooltip title="下一帧（→ 键；Shift+→ 一次 10 帧）。会先暂停">
            <Button size="small" icon={<StepForwardOutlined />} onClick={() => stepFrames(1)} />
          </Tooltip>
          {/* 操作说明收进问号里：这行字每次打开都占着一整行的宽度，
              而它只在第一次用的时候有用 */}
          <Tooltip
            title={`${fps} fps。画面内 Shift+滚轮缩放，放大后直接拖拽平移，双击复原`}
          >
            <Typography.Text type="secondary" style={{ cursor: "help" }}>
              of {totalFrames ?? "..."} <QuestionCircleOutlined />
            </Typography.Text>
          </Tooltip>
        </>
      )}
    </Space>
  );

  return (
    <>
    {/* 画面浮出去之后，原来的位置留一块可调高度的空位：往下拖下沿，工作栏整体下移，
        上面腾出地方放画面浮窗和波形小窗，不互相遮。双击下沿收起。
        这个占位放在 Fragment 的第一格，浮不浮都在（不浮时是 null），后面那块视频的位置不变、不重建 */}
    {floating ? (
      <div style={{ flex: "0 0 auto", height: (flt.gap ?? 0) + 10, position: "relative" }}>
        {(flt.gap ?? 0) > 30 && (
          <div style={{ position: "absolute", inset: "0 0 10px 0", border: "1px dashed #3a3a3a", borderRadius: 6,
            display: "flex", alignItems: "center", justifyContent: "center", color: "#555", fontSize: 12, pointerEvents: "none" }}>
            留给浮窗的空位（拖下沿调高度，双击收起）
          </div>
        )}
        <div
          onMouseDown={gapDrag}
          onDoubleClick={() => setFlt({ gap: 0 })}
          title="往下拖：工作栏下移，上面腾出空位放画面 / 波形浮窗；双击收起"
          style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 10, cursor: "row-resize",
            display: "flex", alignItems: "center", justifyContent: "center" }}
        >
          <div style={{ width: 60, height: 4, borderRadius: 2, background: "#888" }} />
        </div>
      </div>
    ) : null}
    <div
      className={fill && !floating ? "ws-videos" : undefined}
      onMouseMove={floating ? (e) => {
        const nearTop = e.clientY <= e.currentTarget.getBoundingClientRect().top + 38;
        setFltHover((cur) => (cur === nearTop ? cur : nearTop));
      } : undefined}
      onMouseLeave={floating ? () => setFltHover(false) : undefined}
      style={
        floating
          ? {
              position: "fixed", left: flt.left, top: flt.top, width: flt.w, height: flt.h, zIndex: 1090,
              display: "flex", flexDirection: "column", background: "#000", borderRadius: 6,
              border: "1px solid rgba(255,255,255,.18)", boxShadow: "0 8px 28px rgba(0,0,0,.55)", overflow: "hidden",
            }
          : fill
          ? // flex: 1 with minHeight: 0 让这个div占满剩余高度；display:flex + flexDirection:column
            // 使内部子元素按竖向排列（播放速度控制条 + 视频组）。shrinkToFit 或拖过高度
            // 之后改成 flex:"0 0 auto"——按内容（算出来的画面高度）撑开，不抢占整份可用
            // 高度，省下来的空间让给挤在旁边的波形图（或者干脆就是用户想要的高度）。
            {
              display: "flex",
              flexDirection: "column",
              flex: shrinkToFit || customHeight != null ? "0 0 auto" : 1,
              minHeight: 0,
            }
          : undefined
      }
    >
      {controlsPortalTarget ? createPortal(speedControls, controlsPortalTarget) : (
        <div style={{ marginBottom: 8 }}>{speedControls}</div>
      )}
      {/* 浮窗标题栏：按住拖走；锁住后不能拖、不能改大小。放在固定位置（不浮时渲染 null），
          下面那排视频的位置不变，<video> 就不会被 React 重建 */}
      {floating ? (
        <div
          onMouseDown={(e) => fltDrag(e, "move")}
          onDoubleClick={() => setFlt({ on: false })}
          // 标题栏叠在画面上、半透明，只在鼠标放到浮窗上时出现：平时整个浮窗都是画面
          style={{
            position: "absolute", top: 0, left: 0, right: 0, zIndex: 30,
            display: "flex", alignItems: "center", gap: 4, padding: "3px 6px",
            cursor: flt.locked ? "default" : "move", userSelect: "none", color: "#fff", fontSize: 12,
            background: "linear-gradient(rgba(0,0,0,.72), rgba(0,0,0,0))",
            opacity: fltHover ? 1 : 0, pointerEvents: fltHover ? "auto" : "none", transition: "opacity .15s",
          }}
        >
          {videos.length > 1 && (
            <div onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} style={{ display: "flex", gap: 2 }}>
              {[{ key: null as string | null, text: "全部" }, ...videos.map((v) => ({ key: v.label as string | null, text: v.blank ? `${v.label}·${v.blank}` : v.label }))].map((o) => {
                const on = (o.key ?? null) === (soloIdx >= 0 ? savedSoloForSig : null);
                return (
                  <Tooltip key={o.text} title={o.key ? `只看 ${o.key}，放大铺满浮窗（别的几路后台照常同步）` : "几路并排看"}>
                    <span
                      onClick={() => pickSolo(o.key)}
                      style={{ cursor: "pointer", padding: "0 6px", borderRadius: 3, fontSize: 12, lineHeight: "20px", whiteSpace: "nowrap", flexShrink: 0,
                        background: on ? "rgba(146,84,222,.9)" : "rgba(255,255,255,.16)", color: "#fff" }}
                    >
                      {o.text}
                    </span>
                  </Tooltip>
                );
              })}
            </div>
          )}
          <span style={{ flex: 1, textShadow: "0 1px 2px #000", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {flt.locked ? "已锁定位置" : "拖这里移动 · 双击放回"}
          </span>
          <div onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} style={{ display: "flex", gap: 2 }}>
            {[0.5, 1, 1.5, 2].map((s) => (
              <span
                key={s}
                onClick={() => handleSpeedChange(s)}
                title={`播放倍速 ${s}x`}
                style={{
                  cursor: "pointer", padding: "0 5px", borderRadius: 3, fontSize: 11, lineHeight: "20px",
                  background: Math.abs(speed - s) < 0.01 ? "rgba(22,119,255,.9)" : "rgba(255,255,255,.16)", color: "#fff",
                }}
              >
                {s}x
              </span>
            ))}
          </div>
          <Tooltip title="带 IMU 波形全屏放大当前画面">
            <Button size="small" type="text" style={{ color: "#fff", flexShrink: 0 }} icon={<ExpandOutlined />}
              onMouseDown={(e) => e.stopPropagation()} onClick={() => toggleCamFullscreen(soloIdx >= 0 ? soloIdx : 0)} />
          </Tooltip>
          <Tooltip title={flt.locked ? "解锁：可以拖动 / 改大小" : "锁住位置和大小，免得误拖"}>
            <Button size="small" type="text" style={{ color: "#fff", flexShrink: 0 }} icon={flt.locked ? <LockOutlined /> : <UnlockOutlined />}
              onMouseDown={(e) => e.stopPropagation()} onClick={() => setFlt({ locked: !flt.locked })} />
          </Tooltip>
          <Tooltip title="放回页面里">
            <Button size="small" type="text" style={{ color: "#fff", flexShrink: 0 }} icon={<BlockOutlined />}
              onMouseDown={(e) => e.stopPropagation()} onClick={() => setFlt({ on: false })} />
          </Tooltip>
        </div>
      ) : null}
      <div
        ref={rowRef}
        className={fill ? "ws-videos-row" : undefined}
        style={
          fsIdx != null
            ? { display: "flex", width: "100%", height: "100%", background: "#000", position: "relative" }
            : fill
            ? // justifyContent:center 把整排在水平方向居中：算出来的总宽度可能比容器窄
              // （高度先顶到头的情况），留出来的空隙左右对半分，不会挤到一边。
              // 拖过把手之后 customHeight 生效，三路视频靠 rowSize 的 ResizeObserver
              // 自动重新算宽高，不用额外写联动逻辑。
              {
                display: "flex",
                gap: 0,
                flex: floating ? 1 : customHeight != null ? "0 0 auto" : shrinkToFit ? "0 0 auto" : 1,
                height: floating ? undefined : customHeight ?? undefined,
                minHeight: 0,
                justifyContent: "center",
                alignItems: "center",
              }
            : { display: "flex", gap: 12, flexWrap: "wrap" }
        }
      >
        {videos.map((v, i) => {
          // 用行容器的实际像素尺寸 + 这一路的宽高比算出精确像素宽高，不靠 CSS 百分比/
          // flex 在不确定高度的祖先链上瞎推导——量出来多少就是多少，画面绝对不会被裁掉，
          // rowHeight 算出来之前（还没测量到尺寸）先用 flex 等分兜底，避免出现 0x0。
          const aspect = aspects[i] ?? 16 / 9;
          const pixelSize = rowHeight > 0 ? { width: rowHeight * aspect, height: rowHeight } : null;
          return (
            <div
              key={v.label}
              style={
                fsIdx != null
                  ? fsIdx === i
                    ? { width: "100%", height: "100%", flex: "1 1 100%", display: "flex", position: "relative" }
                    : { display: "none" }
                  : fill && !shown(i)
                  ? { display: "none" }
                  : fill
                  ? pixelSize
                    ? { width: pixelSize.width, height: pixelSize.height, flex: "0 0 auto", display: "flex", position: "relative" }
                    : { flex: "1 1 0", minWidth: 0, display: "flex", position: "relative" }
                  : { flex: "1 1 420px", minWidth: 380 }
              }
            >
              {!fill && <Typography.Text type="secondary">{v.label}{v.blank && <span style={BLANK_BADGE}>{v.blank}</span>}</Typography.Text>}
              {fill && v.blank && (
                <Tooltip title="黑屏检测：这一路抽帧看到的是黑屏（摄像头没拿到画面），看别的视角或者只看 IMU">
                  <span style={{ ...BLANK_BADGE, position: "absolute", top: 4, left: 4, zIndex: 3, marginLeft: 0 }}>{v.label} {v.blank}</span>
                </Tooltip>
              )}
              <div
                ref={(el) => {
                  wrapperRefs.current[i] = el;
                }}
                onMouseMove={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const nearBottom = e.clientY >= rect.bottom - 52;
                  setHoverVidIdx((cur) => (nearBottom ? i : cur === i ? null : cur));
                }}
                onMouseLeave={() => setHoverVidIdx((cur) => (cur === i ? null : cur))}
                style={
                  fsIdx === i
                    ? { width: "100%", height: "100%", display: "flex", overflow: "hidden", position: "relative", background: "#000" }
                    : fill
                    ? // overflow:hidden 是关键：放大后的画面只能在自己这一格里放大/拖动，
                      // 不能溢出去盖住旁边两路
                      { flex: 1, minWidth: 0, display: "flex", overflow: "hidden", position: "relative", background: "#000" }
                    : { overflow: "hidden", maxHeight: "45vh", background: "#000", position: "relative" }
                }
              >
                <video
                  ref={(el) => {
                    refs.current[i] = el;
                    // preservesPitch 默认开着会让浏览器在变速时对音频做变调处理，
                    // 这个处理本身就是常见的"改速率后卡顿，暂停重播才顺畅"的元凶之一
                    if (el) el.preservesPitch = false;
                  }}
                  src={v.url}
                  // 视频流在生产环境走单独的端口（8285，见 api/media.ts），对页面来说
                  // 就是跨源了。夜视要把画面画到 canvas 上读亮度，不声明 anonymous 的话
                  // canvas 会被当成"脏了"，getImageData 直接抛错
                  crossOrigin="anonymous"
                  controls={hoverVidIdx === i}
                  controlsList="nofullscreen"
                  preload="auto"
                  style={{
                    ...(fill
                      ? { width: "100%", height: "100%", display: "block", transformOrigin: "center" }
                      : { width: "100%", maxHeight: "45vh", display: "block", transformOrigin: "center" }),
                  }}
                />
                {/* 全屏按钮：非浮窗模式或已进入全屏时显示在右上角；浮窗模式下已收纳进顶部工具栏，不遮挡解锁按钮 */}
                {(!floating || fsIdx === i) && (
                <Tooltip title={fsIdx === i ? "退出全屏（浮动框一并退出）" : "全屏放大画面（带半透明可拖拽 IMU 波形与倍速控制）"}>
                  <button
                    type="button"
                    onMouseDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleCamFullscreen(i);
                    }}
                    style={{
                      position: "absolute",
                      top: 8,
                      right: 8,
                      zIndex: 20,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      padding: "3px 8px",
                      borderRadius: 4,
                      border: "1px solid rgba(255,255,255,0.28)",
                      background: "rgba(0,0,0,0.52)",
                      color: "#fff",
                      fontSize: 12,
                      cursor: "pointer",
                      backdropFilter: "blur(4px)",
                    }}
                  >
                    {fsIdx === i ? <CompressOutlined /> : <ExpandOutlined />}
                    <span>{fsIdx === i ? "退出全屏" : "全屏"}</span>
                  </button>
                </Tooltip>
                )}
                {/* 全屏左上角视角切换条：多视角时直接切视角，不用先退出全屏 */}
                {fsIdx === i && videos.length > 1 && (
                  <div
                    onMouseDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    style={{
                      position: "absolute",
                      top: 8,
                      left: 10,
                      zIndex: 25,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      padding: "3px 5px",
                      borderRadius: 6,
                      background: "rgba(0,0,0,0.55)",
                      border: "1px solid rgba(255,255,255,0.22)",
                      backdropFilter: "blur(4px)",
                    }}
                  >
                    {videos.map((vv, j) => (
                      <button
                        key={vv.label}
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          switchFullscreenCam(j);
                        }}
                        style={{
                          padding: "2px 10px",
                          borderRadius: 4,
                          border: "none",
                          cursor: "pointer",
                          fontSize: 12,
                          lineHeight: "20px",
                          whiteSpace: "nowrap",
                          background: j === i ? "rgba(146,84,222,0.92)" : "rgba(255,255,255,0.12)",
                          color: "#fff",
                          fontWeight: j === i ? 600 : 400,
                        }}
                      >
                        {vv.label}{vv.blank && <span style={BLANK_BADGE}>{vv.blank}</span>}
                      </button>
                    ))}
                  </div>
                )}
                {/* 全屏专属半透明可拖拽浮动框：播放倍速 + 可左右拖动的 IMU 波形；退出全屏自动卸载 */}
                {fsIdx === i && (
                  <div
                    onMouseDown={(e) => e.stopPropagation()}
                    onWheel={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    style={{
                      position: "absolute",
                      left: fsHud.x,
                      top: fsHud.y,
                      width: fsHud.w,
                      zIndex: 30,
                      borderRadius: 8,
                      background: `rgba(14, 17, 23, ${fsHud.opacity})`,
                      backdropFilter: "blur(8px)",
                      border: "1px solid rgba(255,255,255,0.22)",
                      boxShadow: "0 10px 32px rgba(0,0,0,0.55)",
                      color: "#eee",
                      userSelect: "none",
                    }}
                  >
                    {/* 顶部拖拽栏 + 播放/逐帧/倍速/透明度控制 */}
                    <div
                      onMouseDown={(e) => startFsHudDrag(e, "move")}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexWrap: "wrap",
                        padding: "5px 10px",
                        borderBottom: fsHud.collapsed ? "none" : "1px solid rgba(255,255,255,0.12)",
                        cursor: "move",
                        fontSize: 12,
                      }}
                    >
                      <span style={{ color: "#aaa", fontWeight: 600, marginRight: 2 }} title="按住此处拖动浮动框位置">
                        ⋮⋮ IMU 波形
                      </span>
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={() => bus.play("toggle")}
                        style={{
                          background: "rgba(114, 46, 209, 0.78)", color: "#fff", border: "none",
                          borderRadius: 4, padding: "2px 8px", cursor: "pointer", fontSize: 12,
                        }}
                      >
                        {playing ? "⏸ 暂停" : "▶ 播放"}
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={() => bus.step(-1)}
                        title="上一帧"
                        style={{
                          background: "rgba(255,255,255,0.12)", color: "#eee", border: "none",
                          borderRadius: 4, padding: "2px 6px", cursor: "pointer", fontSize: 11,
                        }}
                      >◀</button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={() => bus.step(1)}
                        title="下一帧"
                        style={{
                          background: "rgba(255,255,255,0.12)", color: "#eee", border: "none",
                          borderRadius: 4, padding: "2px 6px", cursor: "pointer", fontSize: 11,
                        }}
                      >▶</button>
                      <span style={{ color: "#aaa", fontSize: 11, marginLeft: 4 }}>倍速</span>
                      {SPEED_OPTIONS.map((r) => (
                        <button
                          key={r}
                          type="button"
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={() => bus.setSpeed(r)}
                          style={{
                            background: Math.abs(speed - r) < 0.01 ? "#1677ff" : "rgba(255,255,255,0.1)",
                            color: "#fff",
                            border: "none",
                            borderRadius: 4,
                            padding: "2px 6px",
                            cursor: "pointer",
                            fontSize: 11,
                            fontWeight: Math.abs(speed - r) < 0.01 ? 600 : 400,
                          }}
                        >
                          {r}x
                        </button>
                      ))}
                      {/* 波形范围：局部 30s vs 全波形 */}
                      <span style={{ display: "inline-flex", background: "rgba(255,255,255,0.08)", borderRadius: 4, padding: 1, marginLeft: 4 }}>
                        <button
                          type="button"
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={() => setFsHud((p) => ({ ...p, fullRange: false }))}
                          title="显示当前播放点附近 30 秒局部波形（可左右拖拽）"
                          style={{
                            background: !fsHud.fullRange ? "#13c2c2" : "transparent",
                            color: "#fff", border: "none", borderRadius: 3, padding: "1px 6px", cursor: "pointer", fontSize: 11,
                          }}
                        >局部30s</button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={() => setFsHud((p) => ({ ...p, fullRange: true }))}
                          title="显示整段完整时间轴全波形"
                          style={{
                            background: fsHud.fullRange ? "#13c2c2" : "transparent",
                            color: "#fff", border: "none", borderRadius: 3, padding: "1px 6px", cursor: "pointer", fontSize: 11,
                          }}
                        >全波形</button>
                      </span>
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={() => setFsHud((p) => ({
                          ...p,
                          allChannels: !p.allChannels,
                          y: !p.allChannels ? Math.max(24, p.y - 140) : p.y,
                        }))}
                        title="切换单通道（Acc X）或全部 6 轴通道"
                        style={{
                          background: fsHud.allChannels ? "#722ed1" : "rgba(255,255,255,0.1)",
                          color: "#fff", border: "none", borderRadius: 4, padding: "2px 6px", cursor: "pointer", fontSize: 11,
                        }}
                      >
                        {fsHud.allChannels ? "6轴" : "单轴"}
                      </button>
                      <span style={{ flex: 1 }} />
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={() => setFsHud((p) => ({
                          ...p,
                          opacity: p.opacity > 0.75 ? 0.42 : p.opacity > 0.55 ? 0.82 : 0.65,
                        }))}
                        title="切换浮动框透明度"
                        style={{
                          background: "rgba(255,255,255,0.1)", color: "#ccc", border: "none",
                          borderRadius: 4, padding: "2px 6px", cursor: "pointer", fontSize: 11,
                        }}
                      >
                        透明 {Math.round(fsHud.opacity * 100)}%
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={() => setFsHud((p) => ({ ...p, collapsed: !p.collapsed }))}
                        style={{
                          background: "rgba(255,255,255,0.1)", color: "#ccc", border: "none",
                          borderRadius: 4, padding: "2px 6px", cursor: "pointer", fontSize: 11,
                        }}
                      >
                        {fsHud.collapsed ? "展开" : "收起"}
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={() => document.exitFullscreen().catch(() => {})}
                        style={{
                          background: "rgba(255,77,79,0.28)", color: "#ffccc7", border: "none",
                          borderRadius: 4, padding: "2px 7px", cursor: "pointer", fontSize: 11,
                        }}
                      >
                        退出全屏
                      </button>
                    </div>
                    {!fsHud.collapsed && (
                      <div style={{ padding: "4px 8px 6px" }}>
                        {renderFullscreenImu ? (
                          renderFullscreenImu({ fullRange: fsHud.fullRange, allChannels: fsHud.allChannels })
                        ) : (
                          <div style={{ padding: "14px 8px", textAlign: "center", fontSize: 12, color: "#aaa" }}>
                            当前样本无 IMU 波形数据
                          </div>
                        )}
                        {/* 底部可随意拖拽的同步播放进度条：拖动时画面与波形实时同步进退 */}
                        {fsDurSec > 0 && (
                          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
                            <span style={{ fontFamily: "monospace", fontSize: 11, color: "#ddd", minWidth: 46 }}>
                              {fmtClock(fsNowSec)}
                            </span>
                            <div
                              onMouseDown={startFsScrub}
                              title="按住拖动进度条，画面与 IMU 波形同步进退"
                              style={{
                                flex: 1, height: 14, display: "flex", alignItems: "center", cursor: "pointer", position: "relative",
                              }}
                            >
                              <div style={{
                                width: "100%", height: 5, borderRadius: 3, background: "rgba(255,255,255,0.18)",
                                position: "relative", overflow: "visible",
                              }}>
                                {(() => {
                                  const lp = bus.getLoop();
                                  if (!lp || fsDurSec <= 0) return null;
                                  const lPct = Math.max(0, Math.min(100, (lp.start / fsDurSec) * 100));
                                  const wPct = Math.max(0.5, Math.min(100 - lPct, ((lp.end - lp.start) / fsDurSec) * 100));
                                  return (
                                    <div style={{
                                      position: "absolute", left: `${lPct}%`, width: `${wPct}%`, top: 0, bottom: 0,
                                      background: "rgba(146, 84, 222, 0.75)", borderRadius: 3,
                                    }} />
                                  );
                                })()}
                                <div style={{
                                  width: `${Math.max(0, Math.min(100, (fsNowSec / fsDurSec) * 100))}%`,
                                  height: "100%", background: "#1677ff", borderRadius: 3,
                                }} />
                                <div style={{
                                  position: "absolute",
                                  left: `${Math.max(0, Math.min(100, (fsNowSec / fsDurSec) * 100))}%`,
                                  top: "50%", transform: "translate(-50%, -50%)",
                                  width: 12, height: 12, borderRadius: "50%",
                                  background: "#fff", border: "2px solid #1677ff",
                                  boxShadow: "0 0 6px rgba(0,0,0,0.6)",
                                }} />
                              </div>
                            </div>
                            <span style={{ fontFamily: "monospace", fontSize: 11, color: "#999", minWidth: 46, textAlign: "right" }}>
                              {fmtClock(fsDurSec)}
                            </span>
                          </div>
                        )}
                        <div style={{ fontSize: 11, color: "rgba(255,255,255,0.5)", marginTop: 2, display: "flex", justifyContent: "space-between" }}>
                          <span>左键拖波形平移 · 滚轮缩放 · 拖动下方进度条同步进退画面</span>
                          <span>按 Esc 退出全屏</span>
                        </div>
                      </div>
                    )}
                    {/* 右边缘拖拽改宽度 */}
                    <div
                      onMouseDown={(e) => startFsHudDrag(e, "resize")}
                      title="拖动调整浮动框宽度"
                      style={{
                        position: "absolute", top: 6, right: 0, bottom: 6, width: 7, cursor: "ew-resize",
                      }}
                    />
                  </div>
                )}
                {/* 夜视画布：逐帧把视频画上来并提亮，盖住原画面。不接鼠标，
                    底部留出控制条那一条；放在框叠层**前面**，绿框不会被糊掉 */}
                <canvas
                  ref={(el) => {
                    nightRefs.current[i] = el;
                  }}
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: "100%",
                    height: "100%",
                    pointerEvents: "none",
                    transformOrigin: "center",
                    display: night > 0 ? "block" : "none",
                  }}
                />
                {/* 狗框叠层：不接鼠标，原生控制条照常能点 */}
                <canvas
                  ref={(el) => {
                    overlayRefs.current[i] = el;
                  }}
                  style={{ position: "absolute", left: 0, top: 0, pointerEvents: "none", transformOrigin: "center" }}
                />
              </div>
            </div>
          );
        })}
      </div>
      {floating &&
        // 浮窗四条边、四个角都能自由拖着改大小（zIndex 高于标题栏与视频，右下角带可见拖拽角标）
        ([
          ["n", { top: 0, left: 16, right: 16, height: 8, cursor: "ns-resize" }],
          ["s", { bottom: 0, left: 16, right: 16, height: 8, cursor: "ns-resize" }],
          ["w", { left: 0, top: 16, bottom: 16, width: 8, cursor: "ew-resize" }],
          ["e", { right: 0, top: 16, bottom: 16, width: 8, cursor: "ew-resize" }],
          ["nw", { left: 0, top: 0, width: 16, height: 16, cursor: "nwse-resize" }],
          ["ne", { right: 0, top: 0, width: 16, height: 16, cursor: "nesw-resize" }],
          ["sw", { left: 0, bottom: 0, width: 16, height: 16, cursor: "nesw-resize" }],
          ["se", {
            right: 0, bottom: 0, width: 18, height: 18, cursor: "nwse-resize",
            background: flt.locked ? "none" : "linear-gradient(135deg, transparent 50%, rgba(255,255,255,0.45) 50%)",
            borderBottomRightRadius: 6,
          }],
        ] as [string, React.CSSProperties][]).map(([k, st]) => (
          <div key={k} onMouseDown={(e) => fltDrag(e, k)}
            style={{ position: "absolute", zIndex: 40, ...st, cursor: flt.locked ? "default" : st.cursor }} />
        ))}
      {fill && !floating && (
        // 三路视频是一整块区域，拖这个把手改这块区域的高度，视频跟着自适应铺满；
        // 双击恢复自动铺满可用高度
        <div
          onMouseDown={handleResizeStart}
          onDoubleClick={() => setCustomHeight(null)}
          title="拖拽调整视频区域高度，双击恢复自动"
          style={{
            flex: "0 0 auto",
            height: 8,
            margin: "2px 0",
            cursor: "row-resize",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <div style={{ width: 40, height: 3, borderRadius: 2, background: "#d9d9d9" }} />
        </div>
      )}
    </div>
    </>
  );
}
