import json, os, re, sys, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import numpy as np

sys.path.insert(0, "/home/toky/label_infra/smart-label/backend")
from app.services.mxacc_service import _csv_5s_enmo, compute_mxacc_from_enmo, load_mxacc_cache, save_mxacc_cache

NAS = "/home/toky/ai_data"
SUITE_DIR = Path(NAS) / ".skin_suite"
CSVMAP_PATH = SUITE_DIR / "mxacc_snap_csvmap.json"
PRIO_PATH = SUITE_DIR / "mxacc_prio_keys.json"
ts_re = re.compile(r"(\d{8})_(\d{2})(\d{2})")


def dedup_paths(paths: list[str]) -> list[str]:
    if len(paths) > 100:
        by_slot = {}
        for p in sorted(paths):
            mo = ts_re.search(os.path.basename(p))
            slot = (mo.group(1), mo.group(2), mo.group(3)) if mo else p
            if slot not in by_slot:
                by_slot[slot] = p
        return [os.path.join(NAS, p) for p in by_slot.values()]
    by_hr = {}
    for p in sorted(paths):
        mo = ts_re.search(os.path.basename(p))
        slot = (mo.group(1), mo.group(2)) if mo else p
        if slot not in by_hr:
            by_hr[slot] = p
    return [os.path.join(NAS, p) for p in by_hr.values()]


def atomic_save(cache: dict) -> None:
    tmp = SUITE_DIR / "mxacc_daily_cache.json.tmp"
    dst = SUITE_DIR / "mxacc_daily_cache.json"
    tmp.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, dst)


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    workers = int(sys.argv[2]) if len(sys.argv) > 2 else 4
    m = json.load(open(CSVMAP_PATH, encoding="utf-8"))
    prio = json.load(open(PRIO_PATH, encoding="utf-8")).get("prio", []) if PRIO_PATH.exists() else []
    prio_set = set(prio)
    rest = sorted([k for k in m if k not in prio_set], key=lambda k: k.split("|")[-1], reverse=True)
    order = [k for k in prio if k in m] + rest

    cache = load_mxacc_cache()
    todo = [k for k in order if k not in cache]
    if limit > 0:
        todo = todo[:limit]
    print(f"MXACC backfill: total={len(order)}, cached={len(cache)}, todo={len(todo)}, workers={workers}", flush=True)
    if not todo:
        return

    t0 = time.time()
    done = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for k in todo:
            paths = dedup_paths(m[k])
            enmo_all = []
            for vals in ex.map(_csv_5s_enmo, paths):
                if vals:
                    enmo_all.extend(vals)
            cache[k] = compute_mxacc_from_enmo(enmo_all)
            done += 1
            if done % 10 == 0 or done == len(todo):
                atomic_save(cache)
                rate = done / max(0.1, time.time() - t0)
                eta = (len(todo) - done) / max(1e-4, rate)
                print(f"  [{done}/{len(todo)}] {k} -> {cache[k]} ({time.time()-t0:.1f}s, ETA {eta/60:.1f}m)", flush=True)

    vals_m2 = [v["m2_acc"] for v in cache.values() if v.get("m2_acc", 0) > 0]
    vals_m30 = [v["m30_acc"] for v in cache.values() if v.get("m30_acc", 0) > 0]
    vals_m60 = [v["m60_acc"] for v in cache.values() if v.get("m60_acc", 0) > 0]
    if vals_m30:
        print(f"Summary ({len(cache)} cached): M2 med={np.median(vals_m2):.3f}g, M30 med={np.median(vals_m30):.3f}g, M60 med={np.median(vals_m60):.3f}g", flush=True)


if __name__ == "__main__":
    main()
