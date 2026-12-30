import { promises as fs } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import {
  buildConnectionString,
  CONNECT_TIMEOUT_MS,
  resolveDbConfig,
} from "../../db/_lib/connection";

export type DatagokrRefreshState = "idle" | "running" | "success" | "error" | "interrupted";

export type DatagokrRefreshStatus = {
  state: DatagokrRefreshState;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  calls: number;
  rows: number;
  total: number;
  message: string;
  error: string | null;
};

type CatalogRow = {
  parentCode: string | null;
  statCode: string;
  statName: string;
  srchYn: "Y" | "N";
  orgCd: string | null;
  orgName: string | null;
  listUrl: string | null;
};

type ApiItem = {
  id: string;
  title: string;
  orgCd: string;
  orgName: string;
  categoryName: string;
  subCategoryName: string;
  listUrl: string;
};

type GlobalRefresh = typeof globalThis & {
  __DATAGOKR_CATALOG_REFRESH_RUNNING__?: boolean;
};

const PAGE_SIZE = 1000;
const HEARTBEAT_STALE_MS = 45_000;
const STAGING_TABLE = "dp.api_stat_list_datagokr_refresh";
const INSERT_BATCH = 500;
const LIST_URL = "https://api.odcloud.kr/api/15077093/v1/dataset";

const webDir = () =>
  path.basename(process.cwd()) === "web" ? process.cwd() : path.join(process.cwd(), "web");
const STATUS_FILE = path.join(webDir(), "data", "datagokr-catalog-refresh", "status.json");
const globalRefresh = globalThis as GlobalRefresh;

const emptyStatus = (): DatagokrRefreshStatus => ({
  state: "idle",
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  calls: 0,
  rows: 0,
  total: 0,
  message: "공공데이터포털 목록 최신화 대기 중입니다.",
  error: null,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();

const byKo = (a: string, b: string) => a.localeCompare(b, "ko");

const pad = (value: number, width: number) => String(value).padStart(width, "0");

async function readStatusFile(): Promise<DatagokrRefreshStatus> {
  try {
    const raw = await fs.readFile(STATUS_FILE, "utf8");
    return { ...emptyStatus(), ...(JSON.parse(raw) as Partial<DatagokrRefreshStatus>) };
  } catch {
    return emptyStatus();
  }
}

async function writeStatus(status: DatagokrRefreshStatus) {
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

  let lastError = "공공데이터포털 목록을 저장할 DB 연결을 찾지 못했습니다.";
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
            has_table_privilege(current_user, 'dp.api_stat_list_datagokr', 'INSERT') as can_insert,
            has_table_privilege(current_user, 'dp.api_stat_list_datagokr', 'TRUNCATE') as can_truncate,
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

function normalizeServiceKey(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed.includes("%")) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

async function readDatagokrApiKey(client: Client) {
  const result = await client.query(
    `
      select api_key
      from dp.api_source
      where lower(provider) in ('datagokr', 'data-go-kr', 'data_go_kr')
        and enabled = true
        and coalesce(api_key, '') <> ''
      order by is_template asc, id asc
      limit 1
    `,
  );
  const apiKey = normalizeServiceKey(text(result.rows[0]?.api_key));
  if (!apiKey) throw new Error("공공데이터포털 API 인증키가 등록되어 있지 않습니다.");
  return apiKey;
}

function isDeleted(value: unknown) {
  const flag = text(value).toUpperCase();
  return flag === "Y" || flag === "TRUE" || flag === "1";
}

async function fetchPage(apiKey: string, page: number) {
  const query =
    `page=${page}&perPage=${PAGE_SIZE}&returnType=JSON` +
    `&cond[list_type::EQ]=${encodeURIComponent("OPEN API")}` +
    `&serviceKey=${encodeURIComponent(apiKey)}`;
  let lastError = "공공데이터포털 목록 조회에 실패했습니다.";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(`${LIST_URL}?${query}`, {
        method: "GET",
        cache: "no-store",
      });
      const json = (await response.json()) as {
        code?: number | string;
        msg?: string;
        matchCount?: number;
        totalCount?: number;
        data?: Array<Record<string, unknown>>;
      };
      if (!response.ok || (json.code != null && Number(json.code) < 0)) {
        throw new Error(text(json.msg) || lastError);
      }
      const rows = Array.isArray(json.data) ? json.data : [];
      return {
        total: Number(json.matchCount ?? json.totalCount ?? 0) || 0,
        rows,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : lastError;
      if (attempt < 3) await sleep(400 * attempt);
    }
  }
  throw new Error(lastError);
}

function toApiItem(row: Record<string, unknown>): ApiItem | null {
  if (text(row.list_type) && text(row.list_type) !== "OPEN API") return null;
  if (isDeleted(row.is_deleted)) return null;
  const id = text(row.id);
  const title = text(row.title);
  if (!id || !title) return null;
  const orgName = text(row.org_nm) || "기관 미상";
  const orgCd = text(row.org_cd) || orgName;
  const listUrl = text(row.page_url) || `https://www.data.go.kr/data/${id}/openapi.do`;
  return {
    id,
    title,
    orgCd,
    orgName,
    categoryName: text(row.new_category_nm) || "기타",
    subCategoryName: text(row.category_nm) || "기타",
    listUrl,
  };
}

function buildCatalog(items: ApiItem[]): CatalogRow[] {
  const orgs = new Map<
    string,
    {
      orgCd: string;
      orgName: string;
      categories: Map<string, Map<string, ApiItem[]>>;
    }
  >();

  for (const item of items) {
    const org = orgs.get(item.orgCd) ?? {
      orgCd: item.orgCd,
      orgName: item.orgName,
      categories: new Map<string, Map<string, ApiItem[]>>(),
    };
    if (!orgs.has(item.orgCd)) orgs.set(item.orgCd, org);
    const category = org.categories.get(item.categoryName) ?? new Map<string, ApiItem[]>();
    if (!org.categories.has(item.categoryName)) org.categories.set(item.categoryName, category);
    const bucket = category.get(item.subCategoryName) ?? [];
    if (!category.has(item.subCategoryName)) category.set(item.subCategoryName, bucket);
    bucket.push(item);
  }

  const rows: CatalogRow[] = [];
  const orgList = [...orgs.values()].sort((a, b) => byKo(a.orgName, b.orgName) || byKo(a.orgCd, b.orgCd));
  orgList.forEach((org, orgOffset) => {
    const orgIndex = orgOffset + 1;
    const orgCode = pad(orgIndex, 10);
    rows.push({
      parentCode: null,
      statCode: orgCode,
      statName: `${orgIndex}. ${org.orgName}`,
      srchYn: "N",
      orgCd: org.orgCd,
      orgName: org.orgName,
      listUrl: null,
    });

    const categories = [...org.categories.entries()].sort((a, b) => byKo(a[0], b[0]));
    categories.forEach(([categoryName, subs], catOffset) => {
      const catIndex = catOffset + 1;
      const catCode = `${orgCode}_${pad(catIndex, 4)}`;
      rows.push({
        parentCode: orgCode,
        statCode: catCode,
        statName: `${orgIndex}.${catIndex}. ${categoryName}`,
        srchYn: "N",
        orgCd: org.orgCd,
        orgName: org.orgName,
        listUrl: null,
      });

      const subCategories = [...subs.entries()].sort((a, b) => byKo(a[0], b[0]));
      subCategories.forEach(([subName, apis], subOffset) => {
        const subIndex = subOffset + 1;
        const subCode = `${catCode}_${pad(subIndex, 4)}`;
        rows.push({
          parentCode: catCode,
          statCode: subCode,
          statName: `${orgIndex}.${catIndex}.${subIndex}. ${subName}`,
          srchYn: "N",
          orgCd: org.orgCd,
          orgName: org.orgName,
          listUrl: null,
        });

        apis
          .slice()
          .sort((a, b) => byKo(a.title, b.title) || byKo(a.id, b.id))
          .forEach((api, apiOffset) => {
            const apiIndex = apiOffset + 1;
            rows.push({
              parentCode: subCode,
              statCode: api.id,
              statName: `${orgIndex}.${catIndex}.${subIndex}.${apiIndex}. ${api.title}`,
              srchYn: "Y",
              orgCd: org.orgCd,
              orgName: org.orgName,
              listUrl: api.listUrl,
            });
          });
      });
    });
  });
  return rows;
}

async function insertRows(client: Client, rows: CatalogRow[]) {
  const createdAt = new Date();
  for (let index = 0; index < rows.length; index += INSERT_BATCH) {
    const batch = rows.slice(index, index + INSERT_BATCH);
    await client.query(
      `
        insert into ${STAGING_TABLE} (
          p_stat_code, stat_code, stat_name, srch_yn, org_cd, org_name, list_url, created_at
        )
        select *
        from unnest(
          $1::text[],
          $2::text[],
          $3::text[],
          $4::text[],
          $5::text[],
          $6::text[],
          $7::text[],
          $8::timestamp[]
        )
      `,
      [
        batch.map((row) => row.parentCode),
        batch.map((row) => row.statCode),
        batch.map((row) => row.statName),
        batch.map((row) => row.srchYn),
        batch.map((row) => row.orgCd),
        batch.map((row) => row.orgName),
        batch.map((row) => row.listUrl),
        batch.map(() => createdAt),
      ],
    );
  }
}

async function swapStaging(client: Client) {
  await client.query("begin");
  try {
    await client.query("truncate table dp.api_stat_list_datagokr");
    await client.query(`
      insert into dp.api_stat_list_datagokr (
        p_stat_code, stat_code, stat_name, srch_yn, org_cd, org_name, list_url, created_at
      )
      select p_stat_code, stat_code, stat_name, srch_yn, org_cd, org_name, list_url, created_at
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
  const publish = async (patch: Partial<DatagokrRefreshStatus>) => {
    status = await writeStatus({ ...status, ...patch, state: patch.state ?? status.state });
  };

  try {
    client = await connectWriter(settingId);
    const db = client;
    const apiKey = await readDatagokrApiKey(db);
    await db.query(`drop table if exists ${STAGING_TABLE}`);
    await db.query(`
      create unlogged table ${STAGING_TABLE}
      (like dp.api_stat_list_datagokr including defaults)
    `);

    const seen = new Set<string>();
    const items: ApiItem[] = [];
    let page = 1;
    let total = 0;
    let calls = 0;

    await publish({
      state: "running",
      message: "공공데이터포털 목록을 가져오는 중입니다.",
      error: null,
    });

    while (true) {
      const fetched = await fetchPage(apiKey, page);
      calls += 1;
      if (fetched.total > 0) total = fetched.total;
      for (const row of fetched.rows) {
        const item = toApiItem(row);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      await publish({
        calls,
        rows: items.length,
        total,
        message: "공공데이터포털 목록을 가져오는 중입니다.",
      });
      if (fetched.rows.length === 0) break;
      if (total > 0 && page * PAGE_SIZE >= total) break;
      if (fetched.rows.length < PAGE_SIZE) break;
      page += 1;
      await sleep(150);
    }

    if (items.length < 1) throw new Error("공공데이터포털 목록을 가져오지 못했습니다.");
    await publish({ message: "가져온 목록을 트리로 정리하는 중입니다.", rows: items.length, total });
    const catalog = buildCatalog(items);
    await insertRows(db, catalog);
    await publish({
      message: "가져온 목록을 저장하는 중입니다.",
      rows: catalog.length,
      total: items.length,
    });
    await swapStaging(db);
    await publish({
      state: "success",
      finishedAt: new Date().toISOString(),
      rows: catalog.length,
      total: items.length,
      message: `공공데이터포털 목록 ${catalog.length.toLocaleString("ko-KR")}건을 최신화했습니다.`,
      error: null,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "공공데이터포털 목록 최신화에 실패했습니다.";
    await publish({
      state: "error",
      finishedAt: new Date().toISOString(),
      error: message,
      message,
    });
  } finally {
    globalRefresh.__DATAGOKR_CATALOG_REFRESH_RUNNING__ = false;
    if (client) {
      try {
        await client.end();
      } catch {
        // ignore
      }
    }
  }
}

export async function getDatagokrRefreshStatus() {
  const status = await readStatusFile();
  if (status.state === "running" && !globalRefresh.__DATAGOKR_CATALOG_REFRESH_RUNNING__) {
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

export async function startDatagokrRefresh(settingId?: number | null) {
  const current = await getDatagokrRefreshStatus();
  if (globalRefresh.__DATAGOKR_CATALOG_REFRESH_RUNNING__ || current.state === "running") {
    return current;
  }

  globalRefresh.__DATAGOKR_CATALOG_REFRESH_RUNNING__ = true;
  const started = await writeStatus({
    ...emptyStatus(),
    state: "running",
    startedAt: new Date().toISOString(),
    message: "공공데이터포털 목록 최신화를 시작합니다.",
  });

  void runRefresh(settingId).catch(async (error) => {
    const message =
      error instanceof Error ? error.message : "공공데이터포털 목록 최신화에 실패했습니다.";
    globalRefresh.__DATAGOKR_CATALOG_REFRESH_RUNNING__ = false;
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
