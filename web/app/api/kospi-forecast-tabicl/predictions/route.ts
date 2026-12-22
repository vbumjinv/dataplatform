import { NextResponse } from "next/server";
import { Client } from "pg";
import { CONNECT_TIMEOUT_MS, buildConnectionString, resolveDbConfig } from "../../db/_lib/connection";

export const runtime = "nodejs";

const schemaName = () => {
  const raw = (process.env.DP_DB_SCHEMA || "dp").trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) throw new Error("DP_DB_SCHEMA 값이 올바르지 않습니다.");
  return raw;
};

const asNumber = (value: unknown) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

const quantile = (raw: unknown, key: string) => {
  if (!raw || typeof raw !== "object") return null;
  return asNumber((raw as Record<string, unknown>)[key]);
};

export async function GET(request: Request) {
  const settingId = Number(new URL(request.url).searchParams.get("dbSettingId"));
  if (!Number.isFinite(settingId) || settingId <= 0) {
    return NextResponse.json({ ok: false, error: "DB 연결을 선택하세요." }, { status: 400 });
  }
  const db = await resolveDbConfig({ settingId: Math.trunc(settingId) });
  if (!db) return NextResponse.json({ ok: false, error: "선택한 DB 연결 설정을 찾을 수 없습니다." }, { status: 400 });
  const connectionString = buildConnectionString(db);
  if (!connectionString) {
    return NextResponse.json({ ok: false, error: "DB 연결 정보를 만들지 못했습니다." }, { status: 400 });
  }

  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  try {
    await client.connect();
    const schema = schemaName();
    const latest = await client.query<{ base_dd: string }>(
      `select base_dd::text as base_dd
       from ${schema}.kospi_tabicl_pred
       order by base_dd desc, load_dtm desc
       limit 1`,
    );
    const baseDate = latest.rows[0]?.base_dd ?? "";
    if (!baseDate) return NextResponse.json({ ok: true, baseDate: "", rows: [] });

    const result = await client.query<{
      horizon: number;
      target_dd: string;
      model_version: string;
      quantiles: Record<string, number> | string;
      yhat_probability: number;
      load_dtm: string;
    }>(
      `select horizon, target_dd::text as target_dd, model_version, quantiles, yhat_probability, load_dtm::text as load_dtm
       from ${schema}.kospi_tabicl_pred
       where base_dd = $1::date
       order by horizon`,
      [baseDate],
    );

    const rows = result.rows.map((row) => {
      const quantiles = typeof row.quantiles === "string" ? JSON.parse(row.quantiles) as Record<string, number> : row.quantiles;
      const median = quantile(quantiles, "0.50");
      const low = quantile(quantiles, "0.10");
      const high = quantile(quantiles, "0.90");
      const probability = asNumber(row.yhat_probability);
      const direction =
        probability == null ? "" : probability >= 0.6 ? "상승" : probability <= 0.4 ? "하락" : "중립";
      return {
        horizon: Number(row.horizon),
        targetDate: row.target_dd,
        modelVersion: row.model_version,
        probability,
        direction,
        expectedReturn: median == null ? null : Math.exp(median) - 1,
        rangeLow: low == null ? null : Math.exp(low) - 1,
        rangeHigh: high == null ? null : Math.exp(high) - 1,
        loadedAt: row.load_dtm,
      };
    });
    return NextResponse.json({ ok: true, baseDate, rows });
  } catch (error) {
    const message = error instanceof Error ? error.message : "TabICL 예측을 불러오지 못했습니다.";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  } finally {
    await client.end();
  }
}
