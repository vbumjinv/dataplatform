import { promises as fs } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import {
  buildConnectionString,
  CONNECT_TIMEOUT_MS,
  resolveDbConfig,
} from "../../db/_lib/connection";

export type FredRefreshState = "idle" | "running" | "success" | "error" | "interrupted";

export type FredRefreshStatus = {
  state: FredRefreshState;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  currentCategory: string | null;
  calls: number;
  rows: number;
  foldersDone: number;
  foldersQueued: number;
  message: string;
  error: string | null;
};

type CatalogRow = {
  nodeId: string;
  parentNodeId: string | null;
  nodeName: string;
  nodeType: "CATEGORY" | "SERIES";
  categoryId: number;
  statCode: string | null;
  cycle: string | null;
  srchYn: "Y" | "N";
  lvl: number | null;
  leafYn: "Y" | "N" | null;
  sortOrd: number;
};

type CategoryTask = {
  categoryId: number;
  nodeId: string;
  treeNo: string;
  level: number;
  name: string;
};

type GlobalRefresh = typeof globalThis & {
  __FRED_CATALOG_REFRESH_RUNNING__?: boolean;
};

const ROOT_ORDER = [33060, 32263, 32991, 32992, 10, 32455, 1, 3008];
const ORG_NAME = "FRED";
const CALLS_PER_MINUTE = 100;
const WORKERS = 2;
const PAGE_SIZE = 1000;
const INSERT_BATCH = 400;
const HEARTBEAT_STALE_MS = 45_000;
const STAGING_TABLE = "dp.api_stat_list_fred_refresh";
const DONE_TABLE = "dp.api_stat_list_fred_refresh_done";

const webDir = () =>
  path.basename(process.cwd()) === "web" ? process.cwd() : path.join(process.cwd(), "web");
const STATUS_FILE = path.join(webDir(), "data", "fred-catalog-refresh", "status.json");
const globalRefresh = globalThis as GlobalRefresh;

const emptyStatus = (): FredRefreshStatus => ({
  state: "idle",
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  currentCategory: null,
  calls: 0,
  rows: 0,
  foldersDone: 0,
  foldersQueued: 0,
  message: "FRED 목록 최신화 대기 중입니다.",
  error: null,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();

const byName = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" });

const treeNoFromName = (name: string) => {
  const match = name.match(/^(\d+(?:\.\d+)*)\./);
  return match ? match[1] : "";
};

async function readStatusFile(): Promise<FredRefreshStatus> {
  try {
    const raw = await fs.readFile(STATUS_FILE, "utf8");
    return { ...emptyStatus(), ...(JSON.parse(raw) as Partial<FredRefreshStatus>) };
  } catch {
    return emptyStatus();
  }
}

async function writeStatus(status: FredRefreshStatus) {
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

  let lastError = "FRED 목록을 저장할 DB 연결을 찾지 못했습니다.";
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
            has_table_privilege(current_user, 'dp.api_stat_list_fred', 'INSERT') as can_insert,
            has_table_privilege(current_user, 'dp.api_stat_list_fred', 'TRUNCATE') as can_truncate,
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

async function readFredApiKey(client: Client) {
  const result = await client.query(
    `
      select api_key
      from dp.api_source
      where lower(provider) = 'fred'
        and enabled = true
        and coalesce(api_key, '') <> ''
      order by is_template asc, id asc
      limit 1
    `,
  );
  const apiKey = text(result.rows[0]?.api_key);
  if (!apiKey) throw new Error("FRED API 인증키가 등록되어 있지 않습니다.");
  return apiKey;
}

class MinuteLimiter {
  private stamps: number[] = [];

  async take() {
    while (true) {
      const now = Date.now();
      this.stamps = this.stamps.filter((stamp) => now - stamp < 60_000);
      if (this.stamps.length < CALLS_PER_MINUTE) {
        this.stamps.push(now);
        return;
      }
      const waitMs = 60_000 - (now - this.stamps[0]) + 25;
      await sleep(Math.max(waitMs, 50));
    }
  }
}

async function fetchFred(apiKey: string, pathAndQuery: string, limiter: MinuteLimiter) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    await limiter.take();
    const join = pathAndQuery.includes("?") ? "&" : "?";
    const response = await fetch(
      `https://api.stlouisfed.org/fred/${pathAndQuery}${join}api_key=${encodeURIComponent(apiKey)}&file_type=json`,
      { method: "GET", cache: "no-store" },
    );
    const json = (await response.json()) as {
      error_code?: number;
      error_message?: string;
      categories?: Array<Record<string, unknown>>;
      seriess?: Array<Record<string, unknown>>;
      count?: number;
    };
    if (response.status === 429 || json.error_code === 429) {
      await sleep(61_000);
      continue;
    }
    if (!response.ok || json.error_code) {
      if (response.status >= 500 && attempt < 6) {
        await sleep(1_000 * attempt);
        continue;
      }
      throw new Error(text(json.error_message) || "FRED 목록 조회에 실패했습니다.");
    }
    return json;
  }
  throw new Error("FRED 호출 한도에 걸려 목록을 가져오지 못했습니다.");
}

async function ensureStaging(client: Client, fresh: boolean) {
  if (fresh) {
    await client.query(`drop table if exists ${DONE_TABLE}`);
    await client.query(`drop table if exists ${STAGING_TABLE}`);
  }
  await client.query(`
    create unlogged table if not exists ${STAGING_TABLE}
    (like dp.api_stat_list_fred including defaults)
  `);
  await client.query(`
    create unique index if not exists api_stat_list_fred_refresh_node_id_idx
    on ${STAGING_TABLE} (node_id)
  `);
  await client.query(`
    create table if not exists ${DONE_TABLE} (
      category_id integer primary key
    )
  `);
}

async function insertRows(client: Client, rows: CatalogRow[]) {
  const now = new Date();
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH) {
    const chunk = rows.slice(offset, offset + INSERT_BATCH);
    await client.query(
      `
        insert into ${STAGING_TABLE} (
          node_id, parent_node_id, node_name, node_type, category_id, stat_code,
          cycle, srch_yn, lvl, leaf_yn, sort_ord, org_name, created_at, updated_at
        )
        select *
        from unnest(
          $1::varchar[],
          $2::varchar[],
          $3::text[],
          $4::varchar[],
          $5::int[],
          $6::varchar[],
          $7::varchar[],
          $8::bpchar[],
          $9::int[],
          $10::bpchar[],
          $11::int[],
          $12::varchar[],
          $13::timestamp[],
          $14::timestamp[]
        )
        on conflict (node_id) do nothing
      `,
      [
        chunk.map((row) => row.nodeId),
        chunk.map((row) => row.parentNodeId),
        chunk.map((row) => row.nodeName),
        chunk.map((row) => row.nodeType),
        chunk.map((row) => row.categoryId),
        chunk.map((row) => row.statCode),
        chunk.map((row) => row.cycle),
        chunk.map((row) => row.srchYn),
        chunk.map((row) => row.lvl),
        chunk.map((row) => row.leafYn),
        chunk.map((row) => row.sortOrd),
        chunk.map(() => ORG_NAME),
        chunk.map(() => now),
        chunk.map(() => now),
      ],
    );
  }
}

async function markDone(client: Client, categoryId: number) {
  await client.query(
    `
      insert into ${DONE_TABLE} (category_id)
      values ($1)
      on conflict do nothing
    `,
    [categoryId],
  );
}

function sortRoots(categories: Array<{ id: number; name: string }>) {
  const rank = new Map(ROOT_ORDER.map((id, index) => [id, index]));
  return categories.slice().sort((a, b) => {
    const left = rank.get(a.id);
    const right = rank.get(b.id);
    if (left != null && right != null) return left - right;
    if (left != null) return -1;
    if (right != null) return 1;
    return byName(a.name, b.name) || a.id - b.id;
  });
}

async function loadResumeState(client: Client) {
  const rows = await client.query(
    `
      select node_id, node_name, node_type, category_id, lvl
      from ${STAGING_TABLE}
      where node_type = 'CATEGORY'
    `,
  );
  const done = await client.query(`select category_id from ${DONE_TABLE}`);
  const doneIds = new Set(done.rows.map((row) => Number(row.category_id)));
  const seen = new Set<string>();
  const allIds = await client.query(`select node_id from ${STAGING_TABLE}`);
  for (const row of allIds.rows) seen.add(text(row.node_id));

  const queue: CategoryTask[] = [];
  if (!doneIds.has(0)) {
    queue.push({ categoryId: 0, nodeId: "", treeNo: "", level: 0, name: "FRED" });
  }
  for (const row of rows.rows) {
    const categoryId = Number(row.category_id);
    if (!Number.isFinite(categoryId) || doneIds.has(categoryId)) continue;
    queue.push({
      categoryId,
      nodeId: text(row.node_id),
      treeNo: treeNoFromName(text(row.node_name)),
      level: Number(row.lvl ?? 1),
      name: text(row.node_name),
    });
  }
  const count = await client.query(`select count(*)::int as n from ${STAGING_TABLE}`);
  return {
    queue,
    seen,
    doneIds,
    rowCount: Number(count.rows[0]?.n ?? 0),
    doneCount: doneIds.size,
  };
}

async function swapStaging(client: Client) {
  await client.query("begin");
  try {
    await client.query("truncate table dp.api_stat_list_fred");
    await client.query(`
      insert into dp.api_stat_list_fred (
        node_id, parent_node_id, node_name, node_type, category_id, stat_code,
        cycle, srch_yn, lvl, leaf_yn, sort_ord, org_name, created_at, updated_at
      )
      select
        node_id, parent_node_id, node_name, node_type, category_id, stat_code,
        cycle, srch_yn, lvl, leaf_yn, sort_ord, org_name, created_at, updated_at
      from ${STAGING_TABLE}
    `);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
  await client.query(`drop table if exists ${DONE_TABLE}`);
  await client.query(`drop table if exists ${STAGING_TABLE}`);
}

async function runRefresh(settingId: number | null | undefined, resume: boolean) {
  let client: Client | null = null;
  let status = await readStatusFile();
  const limiter = new MinuteLimiter();
  let writeChain = Promise.resolve();
  const withWriteLock = async <T>(fn: () => Promise<T>) => {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const publish = async (patch: Partial<FredRefreshStatus>) => {
    status = await writeStatus({ ...status, ...patch, state: patch.state ?? status.state });
  };

  try {
    client = await connectWriter(settingId);
    const db = client;
    const apiKey = await readFredApiKey(db);
    const stagingExists = await db.query(`select to_regclass('${STAGING_TABLE}') as name`);
    const canResume = resume && Boolean(stagingExists.rows[0]?.name);
    await ensureStaging(db, !canResume);

    let queue: CategoryTask[] = [];
    let seen = new Set<string>();
    let doneIds = new Set<number>();
    const queuedIds = new Set<number>();
    let calls = canResume ? status.calls : 0;
    let rows = 0;
    let foldersDone = 0;

    const enqueue = (task: CategoryTask) => {
      if (doneIds.has(task.categoryId) || queuedIds.has(task.categoryId)) return;
      queuedIds.add(task.categoryId);
      queue.push(task);
    };

    if (canResume) {
      const resumed = await loadResumeState(db);
      seen = resumed.seen;
      doneIds = resumed.doneIds;
      rows = resumed.rowCount;
      foldersDone = resumed.doneCount;
      resumed.queue.forEach(enqueue);
      if (rows === 0) {
        await ensureStaging(db, true);
        doneIds = new Set();
      }
    }

    if (rows === 0) {
      enqueue({ categoryId: 0, nodeId: "", treeNo: "", level: 0, name: "FRED" });
    }

    await publish({
      state: "running",
      startedAt: status.startedAt ?? new Date().toISOString(),
      finishedAt: null,
      error: null,
      calls,
      rows,
      foldersDone,
      foldersQueued: queue.length,
      message: "FRED 목록을 가져오는 중입니다.",
    });

    let active = 0;
    let cursor = 0;
    let failed: Error | null = null;

    const runOne = async (task: CategoryTask) => {
      await publish({
        currentCategory: task.name || "FRED",
        message: `${task.name || "FRED"} 목록을 가져오는 중입니다.`,
      });

      const childJson = await fetchFred(
        apiKey,
        `category/children?category_id=${task.categoryId}`,
        limiter,
      );
      const children = (childJson.categories ?? [])
        .map((row) => ({
          id: Number(row.id),
          name: text(row.name),
        }))
        .filter((row) => Number.isFinite(row.id) && row.id > 0 && row.name);
      const orderedChildren = task.categoryId === 0 ? sortRoots(children) : children.sort((a, b) => byName(a.name, b.name) || a.id - b.id);

      const series: Array<{ id: string; title: string; cycle: string | null }> = [];
      if (task.categoryId > 0) {
        let offset = 0;
        let total = 0;
        while (true) {
          const page = await fetchFred(
            apiKey,
            `category/series?category_id=${task.categoryId}&limit=${PAGE_SIZE}&offset=${offset}&order_by=title&sort_order=asc`,
            limiter,
          );
          await withWriteLock(async () => {
            calls += 1;
            await publish({ calls });
          });
          const pageRows = page.seriess ?? [];
          if (page.count && page.count > 0) total = page.count;
          for (const row of pageRows) {
            const id = text(row.id);
            const title = text(row.title);
            if (!id || !title) continue;
            series.push({
              id,
              title,
              cycle: text(row.frequency_short) || null,
            });
          }
          if (pageRows.length === 0) break;
          if (total > 0 && offset + PAGE_SIZE >= total) break;
          if (pageRows.length < PAGE_SIZE) break;
          offset += PAGE_SIZE;
        }
      }

      await withWriteLock(async () => {
        calls += 1;
        const pending: CatalogRow[] = [];
        const nextTasks: CategoryTask[] = [];
        const orderedSeries = series
          .slice()
          .sort((a, b) => byName(a.title, b.title) || a.id.localeCompare(b.id));

        orderedChildren.forEach((child, index) => {
          const sortOrd = index + 1;
          const treeNo = task.treeNo ? `${task.treeNo}.${sortOrd}` : String(sortOrd);
          const nodeId = `C_${child.id}`;
          if (!seen.has(nodeId)) {
            seen.add(nodeId);
            pending.push({
              nodeId,
              parentNodeId: task.categoryId === 0 ? null : task.nodeId,
              nodeName: `${treeNo}. ${child.name}`,
              nodeType: "CATEGORY",
              categoryId: child.id,
              statCode: null,
              cycle: null,
              srchYn: "N",
              lvl: task.level + 1,
              leafYn: null,
              sortOrd,
            });
          }
          nextTasks.push({
            categoryId: child.id,
            nodeId,
            treeNo,
            level: task.level + 1,
            name: `${treeNo}. ${child.name}`,
          });
        });

        orderedSeries.forEach((item, index) => {
          const sortOrd = orderedChildren.length + index + 1;
          const treeNo = task.treeNo ? `${task.treeNo}.${sortOrd}` : String(sortOrd);
          const nodeId = `S_${task.categoryId}_${item.id}`;
          if (seen.has(nodeId)) return;
          seen.add(nodeId);
          pending.push({
            nodeId,
            parentNodeId: task.nodeId,
            nodeName: `${treeNo}. ${item.title}`,
            nodeType: "SERIES",
            categoryId: task.categoryId,
            statCode: item.id,
            cycle: item.cycle,
            srchYn: "Y",
            lvl: null,
            leafYn: null,
            sortOrd,
          });
        });

        if (pending.length > 0) await insertRows(db, pending);
        if (task.categoryId > 0) {
          await db.query(`update ${STAGING_TABLE} set leaf_yn = $1, updated_at = $2 where node_id = $3`, [
            orderedChildren.length > 0 ? "N" : "Y",
            new Date(),
            task.nodeId,
          ]);
        }
        await markDone(db, task.categoryId);
        doneIds.add(task.categoryId);
        rows += pending.length;
        foldersDone += 1;
        nextTasks.forEach(enqueue);
        await publish({
          calls,
          rows,
          foldersDone,
          foldersQueued: Math.max(queue.length - cursor, 0),
        });
      });
    };

    await new Promise<void>((resolve, reject) => {
      const pump = () => {
        if (failed) {
          if (active === 0) reject(failed);
          return;
        }
        while (active < WORKERS && cursor < queue.length) {
          const task = queue[cursor];
          cursor += 1;
          active += 1;
          void runOne(task)
            .catch((error) => {
              failed = error instanceof Error ? error : new Error("FRED 목록 최신화에 실패했습니다.");
            })
            .finally(() => {
              active -= 1;
              if (cursor >= queue.length && active === 0) {
                if (failed) reject(failed);
                else resolve();
                return;
              }
              pump();
            });
        }
        if (cursor >= queue.length && active === 0) resolve();
      };
      pump();
    });

    const count = await db.query(`select count(*)::int as n from ${STAGING_TABLE}`);
    const total = Number(count.rows[0]?.n ?? 0);
    if (total < 1000) {
      throw new Error("FRED 목록을 충분히 가져오지 못했습니다.");
    }

    await publish({ message: "가져온 목록을 저장하는 중입니다.", rows: total });
    await swapStaging(db);
    await publish({
      state: "success",
      finishedAt: new Date().toISOString(),
      rows: total,
      foldersQueued: 0,
      message: `FRED 목록 ${total.toLocaleString("ko-KR")}건을 최신화했습니다.`,
      error: null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "FRED 목록 최신화에 실패했습니다.";
    await publish({
      state: "error",
      finishedAt: new Date().toISOString(),
      error: message,
      message,
    });
  } finally {
    globalRefresh.__FRED_CATALOG_REFRESH_RUNNING__ = false;
    if (client) {
      try {
        await client.end();
      } catch {
        // ignore
      }
    }
  }
}

export async function getFredRefreshStatus() {
  const status = await readStatusFile();
  if (status.state === "running" && !globalRefresh.__FRED_CATALOG_REFRESH_RUNNING__) {
    const updated = status.updatedAt ? Date.parse(status.updatedAt) : 0;
    if (!updated || Date.now() - updated > HEARTBEAT_STALE_MS) {
      return writeStatus({
        ...status,
        state: "interrupted",
        message: "최신화가 중간에 멈췄습니다. 다시 실행하면 이어서 진행합니다.",
      });
    }
  }
  return status;
}

export async function startFredRefresh(settingId?: number | null) {
  const current = await getFredRefreshStatus();
  if (globalRefresh.__FRED_CATALOG_REFRESH_RUNNING__ || current.state === "running") {
    return current;
  }

  const resume = current.state === "interrupted" || current.state === "error";
  globalRefresh.__FRED_CATALOG_REFRESH_RUNNING__ = true;
  const started = await writeStatus({
    ...emptyStatus(),
    state: "running",
    startedAt: new Date().toISOString(),
    calls: resume ? current.calls : 0,
    rows: resume ? current.rows : 0,
    foldersDone: resume ? current.foldersDone : 0,
    message: resume ? "FRED 목록 최신화를 이어서 진행합니다." : "FRED 목록 최신화를 시작합니다.",
  });

  void runRefresh(settingId, resume).catch(async (error) => {
    const message = error instanceof Error ? error.message : "FRED 목록 최신화에 실패했습니다.";
    globalRefresh.__FRED_CATALOG_REFRESH_RUNNING__ = false;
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
