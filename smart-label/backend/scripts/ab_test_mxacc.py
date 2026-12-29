import asyncio, json, os
import numpy as np
from sklearn.model_selection import GroupKFold
from app.db.session import SessionLocal
from app.services.skin_suite_service import (
    build_pool, _locked_test_dogs, _make_clf, _fit_clf, _predict_clf, _metrics_3cls, FEATURE_NAMES
)
from app.services.mxacc_service import load_mxacc_cache

TIER_MAP = {"S0": 0, "S1": 1, "S2": 2}

async def main():
    async with SessionLocal() as db:
        pool = await build_pool(db, source="snap:snap_1215_023304_b6ad")
    cache = load_mxacc_cache()
    rows = []
    for r in pool["rows"]:
        vg = r.get("vet_grade")
        if vg not in TIER_MAP or r["wear_hours"] < 4:
            continue
        mx = cache.get(f"{r['dog_name']}|{r['date']}")
        if not mx:
            continue
        r2 = dict(r)
        r2["features"] = dict(r["features"])
        r2["features"]["m2_acc"] = float(mx.get("m2_acc") or 0.0)
        r2["features"]["m30_acc"] = float(mx.get("m30_acc") or 0.0)
        r2["features"]["m60_acc"] = float(mx.get("m60_acc") or 0.0)
        rows.append(r2)

    print(f"AB test rows (vet-labeled & MXACC cached): {len(rows)} / {sum(1 for r in pool['rows'] if r.get('vet_grade') in TIER_MAP and r['wear_hours'] >= 4)}")
    if len(rows) < 60:
        print("Too few rows cached yet, wait for backfill to finish.")
        return

    y = np.array([TIER_MAP[r["vet_grade"]] for r in rows])
    groups = np.array([r["dog_name"] for r in rows])
    f16 = [k for k, _ in FEATURE_NAMES]
    f19 = f16 + ["m2_acc", "m30_acc", "m60_acc"]

    for name, fkeys in [("16维基线 (无MXACC)", f16), ("19维 (+M2/M30/M60)", f19)]:
        X = np.array([[float(r["features"].get(k, 0.0)) for k in fkeys] for r in rows], dtype=np.float32)
        gkf = GroupKFold(n_splits=min(5, len(set(groups))))
        oof = np.zeros_like(y)
        for tr, va in gkf.split(X, y, groups):
            clf = _make_clf("xgb")
            classes = sorted(set(y[tr].tolist()))
            _fit_clf(clf, X[tr], y[tr], None, groups[tr])
            pred, _ = _predict_clf(clf, classes, X[va], groups[va])
            oof[va] = pred
        m = _metrics_3cls(y, oof)
        print(f"  {name}: acc={m['acc']*100:.2f}%  macro_f1={m['macro_f1']*100:.2f}%  s0_fp={m.get('s0_fp_rate',0)*100:.2f}%  s2_rec={m.get('s2_recall',0)*100:.2f}%")

asyncio.run(main())
