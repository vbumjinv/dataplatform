# TabICLv2 서비스 모델 — 패널(features.panel)로 기준일의 코스피 t+1~t+5 누적 로그수익률 분위수 21개와 상승 확률을 낸다.
# 사전학습 가중치로 맥락 학습만(파인튜닝·재학습 없음). 보정·축소 없이 원래 분포 그대로(축소는 config 의 shrink 로 켤 수 있음, 지금 0), 상승 확률은 그 분포에서 바로 읽음(따로 보정하면 예상 수익률과 방향이 어긋날 수 있어 쓰지 않음).
from __future__ import annotations

import os
from pathlib import Path

import numpy as np
import pandas as pd

CONF = Path(__file__).resolve().parent / "config"


class TabICLv2:
    # ── 준비: 설정 ───────────────────────────────────────────────────
    def __init__(self, cfg: dict, device: str = "cpu"):
        self.cfg, self.device = cfg, device
        self.levels = cfg["levels"]
        self.H = cfg["horizons"]
        self.med = self.levels.index(0.5)

    def qcols(self, h: int) -> list[str]:
        return [f"q{h}_{lv:.2f}" for lv in self.levels]

    # ── 입력 표: 코스피 일별 로그수익률 + 보조 변수(chg = 직전 관측 대비 로그 변화 / level = 그대로) ─────
    def table(self, panel: pd.DataFrame) -> pd.DataFrame:
        cols = {"kospi_r1": panel["log_close"].diff().to_numpy(float)}
        for v in self.cfg["variables"]:
            x = panel[v["id"]]
            if v["transform"] == "chg":
                base = x.ffill()
                x = (np.log(base).diff() if (x.dropna() > 0).all() else base.diff()).where(x.notna())
            cols[f"cov_{v['id']}"] = x.to_numpy(float)
        return pd.DataFrame(cols, index=pd.DatetimeIndex(panel.index, name="timestamp"), dtype=float)

    @staticmethod
    def time_features(tab: pd.DataFrame, y: np.ndarray, tr: np.ndarray, te: np.ndarray):
        """tabicl 공식 시간 특징(index·datetime·periodic). 주기 탐지는 학습 정답만 본다."""
        from tabicl.forecast.transforms import AutoPeriodicEncoder, DatetimeEncoder, IndexEncoder
        rows = np.arange(tr[0], te.max() + 1)
        df = tab.iloc[rows].copy()
        tgt = np.full(len(rows), np.nan)
        tgt[tr - tr[0]] = y[tr]
        df.insert(0, "target", tgt)
        for t in (IndexEncoder(), DatetimeEncoder(), AutoPeriodicEncoder()):
            df = t(df)
        f = df.drop(columns="target").to_numpy(np.float32)
        return f[tr - tr[0]], f[te - tr[0]]

    # ── 분위수: 그달 첫 거래일 b0 까지 최근 4096 거래일 중 정답 확정 행(r + h <= b0)으로 h 마다 따로 맞춤 ──
    #    같은 달 기준일들은 학습 행이 같아 한 번 맞추고 함께 예측한다(모델을 검증할 때와 같은 방식)
    def raw_quantiles(self, panel: pd.DataFrame, dates) -> np.ndarray:
        """반환: (기준일 수, H, 분위수 21)."""
        from tabicl import TabICLRegressor
        m = self.cfg["model"]
        tab = self.table(panel)
        pos = panel.index.get_indexer(pd.DatetimeIndex(dates))
        assert (pos >= 0).all(), "패널에 없는 기준일"
        months = pd.PeriodIndex(panel.index, freq="M")
        out = np.full((len(pos), self.H, len(self.levels)), np.nan)
        for mo in pd.unique(months[pos]):
            idx = np.flatnonzero(months[pos] == mo)
            b0 = int(np.flatnonzero(months == mo)[0])                 # 그달 첫 거래일
            for h in range(1, self.H + 1):
                y = panel[f"y_log{h}"].to_numpy(float)
                tr = np.arange(max(0, b0 - m["context"] + 1), b0 - h + 1)
                tr = tr[np.isfinite(y[tr])]
                Xtr, Xte = self.time_features(tab, y, tr, pos[idx])
                reg = TabICLRegressor(n_estimators=m["n_estimators"], random_state=m["random_state"], device=self.device,
                                      checkpoint_version=m["checkpoint_version"],
                                      model_path=os.environ.get("TABICL_MODEL_PATH") or CONF.parent / "checkpoint" / m["checkpoint_version"])   # 폴더 안 파일, 없으면 그 자리로 내려받음
                reg.fit(Xtr, y[tr])
                out[idx, h - 1] = reg.predict(Xte, output_type="quantiles", alphas=[float(q) for q in self.levels])
        return np.sort(out, axis=2)                                   # 분위수 교차 방지

    # ── 먼 날짜 과잉 움직임 축소: 중앙값의 추가 움직임(t+h − t+1)을 과거 평균 쪽으로 w 만큼 옮김(분포 모양은 그대로) ─────
    def shrink(self, panel: pd.DataFrame, dates, rq: np.ndarray) -> np.ndarray:
        out, days = rq.copy(), panel.index
        for h, w in ((int(k), v) for k, v in self.cfg["shrink"].items()):
            extra = (panel[f"y_log{h}"] - panel["y_log1"])[days >= self.cfg["shrink_mean_start"]]
            for i, b in enumerate(pd.DatetimeIndex(dates)):
                known = extra.iloc[:max(extra.index.get_loc(b) - h + 1, 0)]          # b 에 결과가 확정된 기준일까지만
                out[i, h - 1] += w * (known.mean() - (rq[i, h - 1, self.med] - rq[i, 0, self.med]))
        return out

    # ── 출력: 분위수 + 상승 확률(분포에서 바로 읽음) ─────────────────────
    def prob_above0(self, q: np.ndarray) -> float:
        """분위수 → P(y > 0). 사이는 선형, 범위 밖은 끝 수준의 절반까지만."""
        lv = self.levels
        F = lv[0] / 2 if 0 <= q[0] else 1 - (1 - lv[-1]) / 2 if 0 >= q[-1] else np.interp(0.0, q, lv)
        return 1 - F

    def to_output(self, rq: np.ndarray) -> pd.Series:
        """기준일 1개의 분위수(H, 21) → q{h}_{level} 105개 + p_up{h} 5개."""
        out = {}
        for h in range(1, self.H + 1):
            q = rq[h - 1]
            out |= dict(zip(self.qcols(h), q))
            out[f"p_up{h}"] = float(np.clip(self.prob_above0(q), 1e-6, 1 - 1e-6))
        return pd.Series(out)

    def predict(self, panel: pd.DataFrame, dates) -> pd.DataFrame:
        """반환: 행 = 기준일, 열 = 분위수 105개 + 상승 확률 5개."""
        dates = pd.DatetimeIndex(dates)
        rq = self.shrink(panel, dates, self.raw_quantiles(panel, dates))
        return pd.DataFrame([self.to_output(r) for r in rq], index=dates)
