# TabICLv2 서비스 실행 — DB 입력 테이블에서 패널을 만들고 기준일 b(예측일 전 거래일)의 코스피 t+1~t+5 예측을 낸 뒤
# 출력 테이블 dp.kospi_tabicl_pred 에 저장한다(--dry-run 이면 화면 출력만). 매 거래일 08:30 KST 에 한 번 돌린다.
"""
실행(model/tabicl 폴더에서):
  python run_predict.py                      # 오늘 예측(기준일 = 오늘 전 마지막 거래일)을 dp.kospi_tabicl_pred 에 적재(같은 기준일·모델 버전은 덮어씀)
  python run_predict.py --dry-run            # 저장 없이 화면 출력만(점검용)
  python run_predict.py --date 2026-11-30    # 기준일을 직접 지정(그날까지 자료만 씀, 지난날 다시 내기)
  python run_predict.py --start 2026-11-30 --end 2026-12-17   # 기간 다시 내기(각 기준일 다음 거래일 08:30 에 낸 것처럼)
출력: dp.kospi_tabicl_pred(기준일당 5행). --dry-run 이면 화면 출력만
전제: config/model.json 의 입력 테이블 23개와 출력 테이블 dp.kospi_tabicl_pred 가 DB 에 있음
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import db  # noqa: E402
import features  # noqa: E402
from model import TabICLv2  # noqa: E402

CFG = json.loads((HERE / "config" / "model.json").read_text(encoding="utf-8"))


# ── 1. 기준일: 지정하지 않으면 오늘(KST) 전 마지막 한국 거래일(오늘 행은 장중 적재일 수 있어 쓰지 않음) ─────
def base_date(date: str | None) -> pd.Timestamp:
    if date:
        return pd.Timestamp(date)
    import exchange_calendars as xc
    today = pd.Timestamp.now(tz="Asia/Seoul").tz_localize(None).normalize()
    return xc.get_calendar("XKRX").date_to_session(today - pd.Timedelta(days=1), direction="previous").tz_localize(None)


# ── 2. 출력 테이블 행: 모델 출력 110개(분위수 21 × 5, 상승 확률 5)를 빠짐없이 5행으로 ───────────────
def to_rows(b: pd.Timestamp, nxt: pd.Timestamp, r: pd.Series) -> pd.DataFrame:
    import exchange_calendars as xc
    cal, days = xc.get_calendar("XKRX"), [nxt]
    while len(days) < CFG["horizons"]:
        days.append(cal.next_session(days[-1]).tz_localize(None))
    rows = pd.DataFrame([{"base_dd": b.date(), "horizon": h, "target_dd": days[h - 1].date(), "model_version": CFG["model_version"],
                          "quantiles": {f"{lv:.2f}": float(r[f"q{h}_{lv:.2f}"]) for lv in CFG["levels"]},
                          "yhat_probability": float(r[f"p_up{h}"])} for h in range(1, CFG["horizons"] + 1)])
    assert len(rows) * (len(CFG["levels"]) + 1) == len(r), "모델 출력 수와 테이블에 옮긴 값 수가 다름"
    return rows


# ── 3. 실행: 테이블 확인 → 기준일마다 그날 08:30 기준 패널 → 예측 → DB 저장(--dry-run 이면 안 함) ─────────────────
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="기준일 b(기본 = 오늘 전 마지막 거래일)")
    ap.add_argument("--start", help="지난 기간 다시 내기: 첫 기준일(--end 까지 거래일마다, 각 기준일 다음 거래일 08:30 에 낸 것처럼)")
    ap.add_argument("--end", help="지난 기간 다시 내기: 마지막 기준일")
    ap.add_argument("--dry-run", action="store_true", help="DB 에 저장하지 않고 화면 출력만")
    a = ap.parse_args()
    end = base_date(a.end or a.date)
    need = [CFG["kospi"][k]["table"] for k in ("today", "daily")] + [v["table"] for v in CFG["variables"]]
    if not a.dry_run:
        need.append(CFG["output_table"])
    if miss := db.missing_tables(need):
        raise SystemExit(f"DB({db.SCHEMA})에 없는 테이블: {', '.join(miss)} — DB 관리자에게 확인하세요.")
    panel = features.panel(CFG, end)
    if panel.index[-1] != end:
        raise SystemExit(f"기준일 {end:%Y-%m-%d} 코스피 종가가 DB 에 없습니다(마지막 {panel.index[-1]:%Y-%m-%d}). "
                         "krx_kospi_1001·krx_kospi_dd_trd 적재를 확인하세요.")
    dates = panel.index[(panel.index >= pd.Timestamp(a.start)) & (panel.index <= end)] if a.start else pd.DatetimeIndex([end])
    # 기준일마다 그날까지 자료로만 만든 패널(= 다음 거래일 08:30 에 볼 수 있던 값)이 전체 패널의 그날까지와 같아야
    # 한 번에 맞춰도 각 날 08:30 에 따로 낸 예측과 같다(같은 달은 학습 행이 같음)
    cols = ["log_close", "next_dd", *(v["id"] for v in CFG["variables"])]
    for b in dates[:-1]:
        own = features.panel(CFG, b)
        same = own[cols].equals(panel.loc[:b, cols])
        if not same:
            raise SystemExit(f"기준일 {b:%Y-%m-%d}: 그날 08:30 기준 패널이 전체 패널과 다름 — 기준일마다 따로 실행하세요")
    pred = TabICLv2(CFG).predict(panel, dates)
    for b in dates:
        rows = to_rows(b, panel.loc[b, "next_dd"], pred.loc[b])
        print(f"기준일 {b:%Y-%m-%d} → 예측 시각 {rows.target_dd[0]} 08:30 KST, 모델 {CFG['model_version']}")
        for x in rows.itertuples():
            e = lambda lv: np.expm1(x.quantiles[lv])   # noqa: E731
            print(f"  t+{x.horizon} {x.target_dd}: 중앙 {e('0.50'):+.2%}  범위(0.10~0.90) {e('0.10'):+.2%} ~ {e('0.90'):+.2%}  상승 확률 {x.yhat_probability:.1%}")
        if not a.dry_run:
            print(f"  DB {db.SCHEMA}.{CFG['output_table']} 에 {db.write_pred(CFG['output_table'], rows)}행 적재")


if __name__ == "__main__":
    main()
