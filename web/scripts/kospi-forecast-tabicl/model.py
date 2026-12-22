# TabICLv2 서비스 모델 — 패널(features.panel)로 기준일의 코스피 t+1~t+5 누적 로그수익률 분위수 21개와 상승 확률을 낸다.
# 사전학습 가중치로 맥락 학습만(파인튜닝·재학습 없음). 보정 = 분포 폭(scale) + 상승 확률 로지스틱(config/calibration.json).
from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np
import pandas as pd

CONF = Path(__file__).resolve().parent / "config"


class TabICLv2:
    # ── 준비: 설정·보정값 ───────────────────────────────────────────────────
    def __init__(self, cfg: dict, device: str = "cpu"):
        self.cfg, self.device = cfg, device
        self.levels = cfg["levels"]
        self.H = cfg["horizons"]
        self.params = json.loads((CONF / "calibration.json").read_text(encoding="utf-8"))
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

    # ── 보정 전 분위수: 그달 첫 거래일 b0 까지 최근 4096 거래일 중 정답 확정 행(r + h <= b0)으로 h 마다 따로 맞춤 ──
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

    # ── 보정(P7): 분포 폭(scale) + 상승 확률 로지스틱 ─────────────────────────
    def prob_above0(self, q: np.ndarray) -> float:
        """분위수 → P(y > 0). 사이는 선형, 범위 밖은 끝 수준의 절반까지만."""
        lv = self.levels
        F = lv[0] / 2 if 0 <= q[0] else 1 - (1 - lv[-1]) / 2 if 0 >= q[-1] else np.interp(0.0, q, lv)
        return 1 - F

    def calibrate(self, rq: np.ndarray) -> pd.Series:
        """기준일 1개의 보정 전 분위수(H, 21) → q{h}_{level} 보정 분위수 105개 + p_up{h} 5개."""
        out, dist = {}, self.params["dist"]
        for h in range(1, self.H + 1):
            q = rq[h - 1]
            c, w = self.params[f"{dist}_h{h}"], self.params[f"platt_h{h}"]
            m = q[self.med]
            out |= dict(zip(self.qcols(h), m + c["shift"] + c["scale"] * (q - m)))
            p = float(np.clip(self.prob_above0(q), 1e-6, 1 - 1e-6))   # 보정 전 분포의 P(y > 0)
            out[f"p_up{h}"] = 1 / (1 + np.exp(-(w["coef"] * np.log(p / (1 - p)) + w["intercept"])))
        return pd.Series(out)

    def predict(self, panel: pd.DataFrame, dates) -> pd.DataFrame:
        """반환: 행 = 기준일, 열 = 보정 분위수 105개 + 상승 확률 5개."""
        dates = pd.DatetimeIndex(dates)
        rq = self.raw_quantiles(panel, dates)
        return pd.DataFrame([self.calibrate(r) for r in rq], index=dates)
