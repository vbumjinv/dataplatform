# TabICLv2 서비스 DB 연결 — model/tabicl/.env 의 접속 정보로 PostgreSQL(dp 스키마)에 붙어 입력 테이블을 읽고 출력 테이블에 쓴다.
# 방식은 C:/kospi_pred/service_5/db(settings·connection)와 같다(DP_DB_URL jdbc 형식 + DP_DB_*). 비밀번호는 코드·출력에 쓰지 않는다.
from __future__ import annotations

import json
import os
from functools import lru_cache
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pandas as pd
from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
load_dotenv(HERE / ".env", override=False, interpolate=False, encoding="utf-8-sig")


# ── 1. 접속 설정(.env) ──────────────────────────────────────────────────────
def _endpoint():
    raw = os.environ.get("DP_DB_URL", "").strip()
    if not raw:
        return os.environ.get("DB_HOST", ""), int(os.environ.get("DB_PORT", "5432")), ""
    url = urlsplit(raw.removeprefix("jdbc:"))
    if url.scheme not in ("postgresql", "postgres") or not url.hostname:
        raise ValueError("DP_DB_URL 형식은 jdbc:postgresql://<host>:<port>/[database] 입니다.")
    return url.hostname, url.port or 5432, unquote(url.path.removeprefix("/"))


HOST, PORT, _url_db = _endpoint()
NAME = os.environ.get("DP_DB_NAME") or _url_db or os.environ.get("DB_NAME", "")
USER = os.environ.get("DP_DB_USER") or os.environ.get("DB_USER", "")
PASSWORD = os.environ.get("DP_DB_PASSWORD", os.environ.get("DB_PASSWORD", ""))
SCHEMA = os.environ.get("DP_DB_SCHEMA") or os.environ.get("DB_SCHEMA") or "dp"


@lru_cache(maxsize=1)
def engine():
    from sqlalchemy import create_engine
    from sqlalchemy.engine import URL
    if missing := [k for k, v in {"DP_DB_URL 또는 DB_HOST": HOST, "DP_DB_NAME": NAME, "DP_DB_USER": USER, "DP_DB_PASSWORD": PASSWORD}.items() if not v]:
        raise RuntimeError("PostgreSQL 연결 설정 누락: " + ", ".join(missing))
    url = URL.create("postgresql+psycopg2", username=USER, password=PASSWORD, host=HOST, port=PORT, database=NAME)
    return create_engine(url, pool_pre_ping=True, hide_parameters=True, connect_args={"connect_timeout": 15})


def _q(name: str) -> str:
    assert name.replace("_", "").isalnum(), f"테이블·열 이름이 이상함: {name}"
    return f'"{name}"'


# ── 2. 읽기: 테이블 하나(필요한 열만, 조건은 = 비교) — 읽기 전용 트랜잭션 ───────────────
def read(table: str, cols: list[str], where: dict | None = None) -> pd.DataFrame:
    from sqlalchemy import text
    where = where or {}
    sql = f"SELECT {', '.join(map(_q, cols))} FROM {_q(SCHEMA)}.{_q(table)}"
    if where:
        sql += " WHERE " + " AND ".join(f"{_q(c)} = :w{i}" for i, c in enumerate(where))
    with engine().connect() as conn:
        conn.execute(text("SET TRANSACTION READ ONLY"))
        return pd.read_sql(text(sql), conn, params={f"w{i}": v for i, v in enumerate(where.values())})


def missing_tables(tables: list[str]) -> list[str]:
    """실행 전에 있어야 할 테이블 중 DB 에 없는 것."""
    from sqlalchemy import text
    with engine().connect() as conn:
        have = set(pd.read_sql(text("SELECT table_name FROM information_schema.tables WHERE table_schema = :s"),
                               conn, params={"s": SCHEMA}).table_name)
    return sorted(set(tables) - have)


# ── 3. 쓰기: 출력 테이블에 기준일 5행(같은 기준일·모델 버전은 지우고 다시 넣음, 한 트랜잭션) ──────
def write_pred(table: str, rows: pd.DataFrame) -> int:
    from sqlalchemy import text
    keys = rows[["base_dd", "model_version"]].drop_duplicates()
    assert len(keys) == 1, "한 번에 기준일 하나만 쓴다"
    cols = ["base_dd", "horizon", "target_dd", "model_version", "quantiles", "yhat_probability"]
    vals = ", ".join("CAST(:quantiles AS jsonb)" if c == "quantiles" else f":{c}" for c in cols)
    with engine().begin() as conn:
        conn.execute(text(f"DELETE FROM {_q(SCHEMA)}.{_q(table)} WHERE base_dd = :b AND model_version = :v"),
                     {"b": keys.base_dd.iloc[0], "v": keys.model_version.iloc[0]})
        conn.execute(text(f"INSERT INTO {_q(SCHEMA)}.{_q(table)} ({', '.join(cols)}) VALUES ({vals})"),
                     [{c: (json.dumps(r[c]) if c == "quantiles" else r[c]) for c in cols} for r in rows.to_dict("records")])
    return len(rows)
