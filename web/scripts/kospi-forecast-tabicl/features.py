# TabICLv2 서비스 입력 만들기 — DB 테이블 23개(코스피 + 보조 변수 22개)를 읽어 모델을 만들 때와
# 같은 규칙으로 정리(주말·휴장 복사 행·튀는 값 제거)하고 08:30 예측 시각 기준으로 정렬한 패널(행 = 기준일)을 만든다. 파일 저장 없음.
from __future__ import annotations

import numpy as np
import pandas as pd

import db

# 값 날짜 D 의 현지 확정 시각(이 모델이 쓰는 원천만)
RULES = {"krx_close": ("Asia/Seoul", 15, 40), "us_close": ("America/New_York", 16, 15), "monthly": ("Asia/Seoul", 18, 0)}


# ── 1. 값 다듬기 ─────────────────────────────────────────────────────────────
def num(s) -> pd.Series:
    return pd.to_numeric(pd.Series(s).astype("string").str.replace(",", "").str.strip(), errors="coerce").astype(float)


def to_date(s) -> pd.DatetimeIndex:
    """'YYYYMM'(월별 → 말일) · 'YYYYMMDD' · 'YYYY-MM-DD...'(날짜형 포함) → 날짜."""
    s = pd.Series(s).astype(str).str.strip()
    if s.str.fullmatch(r"\d{6}").all():
        d = pd.to_datetime(s, format="%Y%m") + pd.offsets.MonthEnd(0)
    elif s.str.fullmatch(r"\d{8}").all():
        d = pd.to_datetime(s, format="%Y%m%d")
    else:
        d = pd.to_datetime(s.str[:10], format="%Y-%m-%d")
    return pd.DatetimeIndex(d).normalize()


def cut(d: pd.DataFrame, date_col: str, start, end) -> pd.DataFrame:
    """읽은 행을 [start, end] 날짜로 자른다(모델을 만들 때와 같은 기간 → 같은 정리 결과)."""
    dd = to_date(d[date_col])
    return d[((dd >= start) & (dd <= end))].reset_index(drop=True)


def drop_copies(df: pd.DataFrame) -> pd.Series:
    """휴장 복사 행(True = 지움): (시가=고가=저가=종가 이거나, 거래량이 보통 있는 원천에서 거래량 0) 이면서 종가가 전 행과 같음."""
    flat = pd.Series(False, index=df.index)
    o = df[["Open", "High", "Low", "Close"]].astype(float)
    flat |= o.notna().all(axis=1) & o.nunique(axis=1).eq(1)
    v = df["Volume"].astype(float)
    if v.median() > 0:                                           # 지수처럼 거래량이 늘 0 인 원천은 건너뜀
        flat |= v.eq(0)
    c = df["Close"].astype(float)
    return flat & c.eq(c.shift(1))


def spikes(v: pd.Series, jump: float = 1.0) -> pd.Series:
    """하루만 두 배 넘게(또는 절반 아래로) 튀었다 되돌아오는 값(True = 지움). 양수 시계열만."""
    if not len(v) or (v <= 0).any():
        return pd.Series(False, index=v.index)
    lr = np.log(v).diff()
    lim = np.log1p(jump)
    return (lr.abs() > lim) & (lr.shift(-1).abs() > lim) & (np.sign(lr) != np.sign(lr.shift(-1)))


# ── 2. 테이블 읽기 → 정리된 시계열 ──────────────────────────────────────────────
def kospi(cfg: dict, start, end) -> pd.Series:
    """코스피 종가: krx_kospi_dd_trd(idx_nm=코스피)를 기본으로, krx_kospi_1001 에 있는 날짜는 1001 값(같은 날짜면 마지막 load_dtm)."""
    k = cfg["kospi"]
    d = cut(db.read(k["daily"]["table"], [k["daily"]["date_col"], k["daily"]["close_col"]], k["daily"]["where"]), k["daily"]["date_col"], start, end)
    s = pd.Series(num(d[k["daily"]["close_col"]]).to_numpy(), index=to_date(d[k["daily"]["date_col"]]))
    t = cut(db.read(k["today"]["table"], [k["today"]["date_col"], k["today"]["close_col"], "load_dtm"]), k["today"]["date_col"], start, end)
    if len(t):
        t = t.sort_values("load_dtm", kind="stable").drop_duplicates(k["today"]["date_col"], keep="last")
        s1 = pd.Series(num(t[k["today"]["close_col"]]).to_numpy(), index=to_date(t[k["today"]["date_col"]]))
        s = pd.concat([s[~s.index.isin(s1.index)], s1])
    return s[~s.index.duplicated(keep="last")].sort_index().dropna()


def series(v: dict, kospi_days: pd.DatetimeIndex, start, end) -> pd.Series:
    """보조 변수 1개: yfinance_* 는 종가(휴장 정리), bok_* 는 data_value(월말 날짜)."""
    if v["kind"] == "bok":
        d = cut(db.read(v["table"], ["time", "data_value"], v["where"]), "time", start, end)
        f = pd.DataFrame({"value": num(d["data_value"]).to_numpy()}, index=to_date(d["time"]))
    else:
        d = cut(db.read(v["table"], ["date", "open", "high", "low", "close", "volume"], v["where"]), "date", start, end)
        f = pd.DataFrame({k: num(d[k.lower()]).to_numpy() for k in ("Open", "High", "Low", "Close", "Volume")}, index=to_date(d["date"]))
        f["value"] = f["Close"]
    f = f[~f.index.duplicated(keep="last")].sort_index()
    if v["weekend_rule"] == "exchange":
        f = f[f.index.dayofweek < 5]
        f = f[~drop_copies(f)]
        if v["rule"] == "krx_close":                                 # 국내 장: 코스피 거래일 행만(코스피 자료 시작 전은 둠)
            f = f[f.index.isin(kospi_days) | (f.index < kospi_days.min())]
    s = f["value"].dropna()
    if v["weekend_rule"] == "exchange":
        s = s[~spikes(s)]
    return s


# ── 3. 시점 정렬: 기준일 b 마다 '다음 거래일 08:30 KST 전에 확정된 마지막 값' ─────────────────
def pred_times(base: pd.DatetimeIndex, hour: int, minute: int):
    """기준일 → (다음 거래일, 예측 시각 UTC). 마지막 기준일의 다음 거래일은 한국 거래소 달력(XKRX)."""
    import exchange_calendars as xc
    nxt = pd.Series(base[1:].append(pd.DatetimeIndex([pd.NaT])), index=base)
    nxt.iloc[-1] = xc.get_calendar("XKRX").next_session(base[-1]).tz_localize(None)
    nxt = pd.DatetimeIndex(nxt)
    return nxt, pd.DatetimeIndex(nxt + pd.Timedelta(hours=hour, minutes=minute)).tz_localize("Asia/Seoul").tz_convert("UTC")


def asof_join(base, pred_at, values: pd.Series, rule: str, lag_days: int, stale_days: int) -> pd.DataFrame:
    """반환: index=기준일, 열 value·src_date·age_h(예측 시각 − 확정 시각, 시간 > 0)."""
    tz, h, m = RULES[rule]
    v = values.dropna().sort_index()
    av = (pd.DatetimeIndex(v.index).normalize() + pd.Timedelta(hours=h, minutes=m) + pd.Timedelta(days=lag_days)) \
        .tz_localize(tz, ambiguous="NaT", nonexistent="shift_forward").tz_convert("UTC")
    ok = ~pd.isna(av)
    right = pd.DataFrame({"value": v.to_numpy()[ok], "src_date": v.index[ok], "_av": pd.DatetimeIndex(av[ok]).as_unit("ns")}).sort_values("_av")
    left = pd.DataFrame({"_dd": base, "_pa": pd.DatetimeIndex(pred_at).as_unit("ns")})
    j = pd.merge_asof(left.sort_values("_pa"), right, left_on="_pa", right_on="_av", direction="backward",
                      allow_exact_matches=False, tolerance=pd.Timedelta(days=stale_days))
    j = j.set_index("_dd").reindex(base)
    j["age_h"] = (j["_pa"] - j["_av"]).dt.total_seconds() / 3600
    if (j["age_h"].dropna() <= 0).any():
        raise RuntimeError("예측 시각 뒤에 확정된 값이 붙음 — 미래 정보")
    return j[["value", "src_date", "age_h"]]


# ── 4. 패널: 행 = 기준일(코스피 거래일, panel_start ~ end), 열 = log_close·y_log1~5·변수 22개(원 값) ─────
def panel(cfg: dict, end: pd.Timestamp) -> pd.DataFrame:
    start = pd.Timestamp(cfg["read_start"])
    close = kospi(cfg, start, end)
    kospi_days = pd.DatetimeIndex(close.index)
    close = close[close.index >= cfg["panel_start"]]
    base = pd.DatetimeIndex(close.index)
    nxt, pa = pred_times(base, *cfg["pred_time_kst"])
    lc = pd.Series(np.log(close.to_numpy()), index=base)
    cols = {"next_dd": nxt, "log_close": lc.to_numpy()}
    cols |= {f"y_log{h}": (lc.shift(-h) - lc).to_numpy() for h in range(1, cfg["horizons"] + 1)}   # 학습 정답(마지막 h 행은 NaN)
    for v in cfg["variables"]:
        j = asof_join(base, pa, series(v, kospi_days, start, end), v["rule"], v["lag_days"], v["stale_days"])
        new = j["src_date"].notna() & j["src_date"].ne(j["src_date"].shift(1))
        cols[v["id"]] = (j["value"].where(new) if v["weekend_rule"] == "exchange" else j["value"]).to_numpy(float)   # 거래소 값: 새 값 없는 날 NaN
    p = pd.DataFrame(cols, index=base)
    p.index.name = "base_dd"
    return p
