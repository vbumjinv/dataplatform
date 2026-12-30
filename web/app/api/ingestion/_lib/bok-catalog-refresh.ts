import { promises as fs } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import {
  buildConnectionString,
  CONNECT_TIMEOUT_MS,
  resolveDbConfig,
} from "../../db/_lib/connection";

export type BokRefreshState = "idle" | "running" | "success" | "error" | "interrupted";

export type BokRefreshStatus = {
  state: BokRefreshState;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  calls: number;
  rows: number;
  total: number;
  message: string;
  error: string | null;
};

type BokRow = {
  parentCode: string;
  statCode: string;
  statName: string;
  cycle: string | null;
  srchYn: string;
  orgName: string | null;
};

type GlobalRefresh = typeof globalThis & {
  __BOK_CATALOG_REFRESH_RUNNING__?: boolean;
};

const PAGE_SIZE = 100;
const HEARTBEAT_STALE_MS = 45_000;
const STAGING_TABLE = "dp.api_stat_list_bok_refresh";

const webDir = () =>
  path.basename(process.cwd()) === "web" ? process.cwd() : path.join(process.cwd(), "web");
const STATUS_FILE = path.join(webDir(), "data", "bok-catalog-refresh", "status.json");
const globalRefresh = globalThis as GlobalRefresh;

const emptyStatus = (): BokRefreshStatus => ({
  state: "idle",
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  calls: 0,
  rows: 0,
  total: 0,
  message: "한국은행 목록 최신화 대기 중입니다.",
  error: null,
});

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();

async function readStatusFile(): Promise<BokRefreshStatus> {
  try {
    const raw = await fs.readFile(STATUS_FILE, "utf8");
    return { ...emptyStatus(), ...(JSON.parse(raw) as Partial<BokRefreshStatus>) };
  } catch {
    return emptyStatus();
  }
}

async function writeStatus(status: BokRefreshStatus) {
  await fs.mkdir(path.dirname(STATUS_FILE), { recursive: true });
  const next = { ...status, updatedAt: new Date().toISOString() };
  await fs.writeFile(STATUS_FILE, JSON.stringify(next, null, 2), "utf8");
  return next;
}

const bootstrapConnection = () =>
  buildConnectionString({
    url: process.env.DP_DB_URL,
    database: process.env.DP_DB_NAME,
    user: process.env.DP_DB_USER,
    password: process.env.DP_DB_PASSWORD,
  });

async function listSettingIds() {
  const connectionString = bootstrapConnection();
  if (!connectionString) return [] as number[];
  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  try {
    await client.connect();
    const result = await client.query(
      "select id from public.app_db_connection_setting order by id asc",
    );
    return result.rows
      .map((row) => Number(row.id))
      .filter((id) => Number.isFinite(id) && id > 0);
  } finally {
    try {
      await client.end();
    } catch {
      // ignore
    }
  }
}

async function connectWriter(settingId?: number | null) {
  const catalogDb = (process.env.DP_DB_NAME ?? "").trim();
  const candidates: number[] = [];
  if (typeof settingId === "number" && settingId > 0) candidates.push(settingId);
  for (const id of await listSettingIds()) {
    if (!candidates.includes(id)) candidates.push(id);
  }

  let lastError = "한국은행 목록을 저장할 DB 연결을 찾지 못했습니다.";
  for (const id of candidates) {
    const resolved = await resolveDbConfig({ settingId: id });
    if (!resolved) continue;
    if (catalogDb && resolved.database !== catalogDb) continue;
    const connectionString = buildConnectionString(resolved);
    if (!connectionString) continue;
    const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
    try {
      await client.connect();
      const priv = await client.query(
        `
          select
            current_database() as db_name,
            has_table_privilege(current_user, 'dp.api_stat_list_bok', 'INSERT') as can_insert,
            has_table_privilege(current_user, 'dp.api_stat_list_bok', 'TRUNCATE') as can_truncate,
            has_schema_privilege(current_user, 'dp', 'CREATE') as can_create
        `,
      );
      const row = priv.rows[0] as
        | { db_name?: string; can_insert?: boolean; can_truncate?: boolean; can_create?: boolean }
        | undefined;
      if (
        row?.can_insert &&
        row.can_truncate &&
        row.can_create &&
        (!catalogDb || row.db_name === catalogDb)
      ) {
        return client;
      }
      await client.end();
    } catch (error) {
      lastError = error instanceof Error ? error.message : lastError;
      try {
        await client.end();
      } catch {
        // ignore
      }
    }
  }
  throw new Error(lastError);
}

async function readBokApiKey(client: Client) {
  const result = await client.query(
    `
      select api_key
      from dp.api_source
      where lower(provider) = 'bok'
        and enabled = true
        and coalesce(api_key, '') <> ''
      order by is_template asc, id asc
      limit 1
    `,
  );
  const apiKey = text(result.rows[0]?.api_key);
  if (!apiKey) throw new Error("한국은행 API 인증키가 등록되어 있지 않습니다.");
  return apiKey;
}

async function fetchPage(apiKey: string, start: number, end: number) {
  const url =
    `https://ecos.bok.or.kr/api/StatisticTableList/${encodeURIComponent(apiKey)}` +
    `/json/kr/${start}/${end}/`;
  const response = await fetch(url, { method: "GET", cache: "no-store" });
  const json = (await response.json()) as {
    RESULT?: { CODE?: string; MESSAGE?: string };
    StatisticTableList?: {
      list_total_count?: number | string;
      row?: Array<Record<string, unknown>>;
    };
  };
  if (json.RESULT?.CODE) {
    const code = text(json.RESULT.CODE);
    if (code === "INFO-200") return { total: 0, rows: [] as BokRow[] };
    throw new Error(text(json.RESULT.MESSAGE) || "한국은행 목록 조회에 실패했습니다.");
  }
  const block = json.StatisticTableList;
  const rows = (block?.row ?? []).map((row) => ({
    parentCode: text(row.P_STAT_CODE) || "*",
    statCode: text(row.STAT_CODE),
    statName: text(row.STAT_NAME),
    cycle: text(row.CYCLE) || null,
    srchYn: text(row.SRCH_YN) || "N",
    orgName: text(row.ORG_NAME) || null,
  })).filter((row) => row.statCode && row.statName);
  return {
    total: Number(block?.list_total_count ?? rows.length) || 0,
    rows,
  };
}

async function swapStaging(client: Client) {
  await client.query("begin");
  try {
    await client.query("truncate table dp.api_stat_list_bok");
    await client.query(`
      insert into dp.api_stat_list_bok (
        p_stat_code, stat_code, stat_name, cycle, srch_yn, org_name, created_at
      )
      select p_stat_code, stat_code, stat_name, cycle, srch_yn, org_name, created_at
      from ${STAGING_TABLE}
    `);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
  await client.query(`drop table if exists ${STAGING_TABLE}`);
}

async function runRefresh(settingId?: number | null) {
  let client: Client | null = null;
  let status = await readStatusFile();
  const publish = async (patch: Partial<BokRefreshStatus>) => {
    status = await writeStatus({ ...status, ...patch, state: patch.state ?? status.state });
  };

  try {
    client = await connectWriter(settingId);
    const db = client;
    const apiKey = await readBokApiKey(db);
    await db.query(`drop table if exists ${STAGING_TABLE}`);
    await db.query(`
      create unlogged table ${STAGING_TABLE}
      (like dp.api_stat_list_bok including defaults)
    `);

    const seen = new Set<string>();
    let start = 1;
    let total = 0;
    let calls = 0;
    let rows = 0;

    await publish({
      state: "running",
      message: "한국은행 목록을 가져오는 중입니다.",
      error: null,
    });

    while (true) {
      const end = start + PAGE_SIZE - 1;
      const page = await fetchPage(apiKey, start, end);
      calls += 1;
      if (page.total > 0) total = page.total;
      const pending = page.rows.filter((row) => {
        if (seen.has(row.statCode)) return false;
        seen.add(row.statCode);
        return true;
      });
      if (pending.length > 0) {
        await db.query(
          `
            insert into ${STAGING_TABLE} (
              p_stat_code, stat_code, stat_name, cycle, srch_yn, org_name, created_at
            )
            select *
            from unnest(
              $1::varchar[],
              $2::varchar[],
              $3::varchar[],
              $4::varchar[],
              $5::bpchar[],
              $6::varchar[],
              $7::timestamp[]
            )
          `,
          [
            pending.map((row) => row.parentCode),
            pending.map((row) => row.statCode),
            pending.map((row) => row.statName),
            pending.map((row) => row.cycle),
            pending.map((row) => row.srchYn),
            pending.map((row) => row.orgName),
            pending.map(() => new Date()),
          ],
        );
        rows += pending.length;
      }
      await publish({ calls, rows, total, message: "한국은행 목록을 가져오는 중입니다." });
      if (page.rows.length === 0 || (total > 0 && start + PAGE_SIZE - 1 >= total)) break;
      start += PAGE_SIZE;
    }

    if (rows < 1) throw new Error("한국은행 목록을 가져오지 못했습니다.");
    await publish({ message: "가져온 목록을 저장하는 중입니다.", rows, total });
    await swapStaging(db);
    await publish({
      state: "success",
      finishedAt: new Date().toISOString(),
      rows,
      total: total || rows,
      message: `한국은행 목록 ${rows.toLocaleString("ko-KR")}건을 최신화했습니다.`,
      error: null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "한국은행 목록 최신화에 실패했습니다.";
    await publish({
      state: "error",
      finishedAt: new Date().toISOString(),
      error: message,
      message,
    });
  } finally {
    globalRefresh.__BOK_CATALOG_REFRESH_RUNNING__ = false;
    if (client) {
      try {
        await client.end();
      } catch {
        // ignore
      }
    }
  }
}

export async function getBokRefreshStatus() {
  const status = await readStatusFile();
  if (status.state === "running" && !globalRefresh.__BOK_CATALOG_REFRESH_RUNNING__) {
    const updated = status.updatedAt ? Date.parse(status.updatedAt) : 0;
    if (!updated || Date.now() - updated > HEARTBEAT_STALE_MS) {
      return writeStatus({
        ...status,
        state: "interrupted",
        message: "최신화가 중간에 멈췄습니다. 다시 실행하면 처음부터 다시 받습니다.",
      });
    }
  }
  return status;
}

export async function startBokRefresh(settingId?: number | null) {
  const current = await getBokRefreshStatus();
  if (globalRefresh.__BOK_CATALOG_REFRESH_RUNNING__ || current.state === "running") {
    return current;
  }

  globalRefresh.__BOK_CATALOG_REFRESH_RUNNING__ = true;
  const started = await writeStatus({
    ...emptyStatus(),
    state: "running",
    startedAt: new Date().toISOString(),
    message: "한국은행 목록 최신화를 시작합니다.",
  });

  void runRefresh(settingId).catch(async (error) => {
    const message = error instanceof Error ? error.message : "한국은행 목록 최신화에 실패했습니다.";
    globalRefresh.__BOK_CATALOG_REFRESH_RUNNING__ = false;
    await writeStatus({
      ...(await readStatusFile()),
      state: "error",
      finishedAt: new Date().toISOString(),
      error: message,
      message,
    });
  });
  return started;
}
