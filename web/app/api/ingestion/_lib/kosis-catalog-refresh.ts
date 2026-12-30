import { promises as fs } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import {
  buildConnectionString,
  CONNECT_TIMEOUT_MS,
  resolveDbConfig,
} from "../../db/_lib/connection";

export type KosisRefreshState = "idle" | "running" | "success" | "error" | "interrupted";

export type KosisRefreshStatus = {
  state: KosisRefreshState;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  currentView: string | null;
  currentViewName: string | null;
  viewIndex: number;
  viewCount: number;
  calls: number;
  rows: number;
  foldersDone: number;
  foldersQueued: number;
  message: string;
  error: string | null;
};

type CatalogRow = {
  nodeId: number;
  parentCode: string;
  statCode: string;
  treeNo: string;
  statNameNo: string;
  statName: string;
  srchYn: "Y" | "N";
  vwCd: string;
  statId: string | null;
  sendDe: string | null;
  levelNo: number;
  fullPath: string;
};

type FolderTask = {
  vwCd: string;
  parentListId: string;
  parentCode: string;
  parentTreeNo: string;
  parentLevel: number;
  parentPath: string;
  parentIsRoot: boolean;
};

type GlobalRefresh = typeof globalThis & {
  __KOSIS_CATALOG_REFRESH_RUNNING__?: boolean;
};

const VIEWS = [
  { vwCd: "MT_ZTITLE", name: "국내통계 주제별", treeNo: "1" },
  { vwCd: "MT_OTITLE", name: "국내통계 기관별", treeNo: "2" },
  { vwCd: "MT_GTITLE01", name: "e-지방지표(주제별)", treeNo: "3" },
  { vwCd: "MT_GTITLE02", name: "e-지방지표(지역별)", treeNo: "4" },
  { vwCd: "MT_CHOSUN_TITLE", name: "광복이전통계(1908~1943)", treeNo: "5" },
  { vwCd: "MT_HANKUK_TITLE", name: "대한민국통계연감", treeNo: "6" },
  { vwCd: "MT_STOP_TITLE", name: "작성중지통계", treeNo: "7" },
  { vwCd: "MT_RTITLE", name: "국제통계", treeNo: "8" },
  { vwCd: "MT_BUKHAN", name: "북한통계", treeNo: "9" },
  { vwCd: "MT_TM1_TITLE", name: "대상별통계", treeNo: "10" },
  { vwCd: "MT_TM2_TITLE", name: "이슈별통계", treeNo: "11" },
  { vwCd: "MT_ETITLE", name: "영문 KOSIS", treeNo: "12" },
] as const;

const ORG_NAME = "통계청";
const CALLS_PER_MINUTE = 150;
const WORKERS = 3;
const INSERT_BATCH = 400;
const HEARTBEAT_STALE_MS = 45_000;
const STAGING_TABLE = "dp.api_stat_list_kosis_refresh";
const DONE_TABLE = "dp.api_stat_list_kosis_refresh_done";

const webDir = () =>
  path.basename(process.cwd()) === "web" ? process.cwd() : path.join(process.cwd(), "web");
const STATUS_FILE = path.join(webDir(), "data", "kosis-catalog-refresh", "status.json");

const globalRefresh = globalThis as GlobalRefresh;

const emptyStatus = (): KosisRefreshStatus => ({
  state: "idle",
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  currentView: null,
  currentViewName: null,
  viewIndex: 0,
  viewCount: VIEWS.length,
  calls: 0,
  rows: 0,
  foldersDone: 0,
  foldersQueued: 0,
  message: "통계청 목록 최신화 대기 중입니다.",
  error: null,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const text = (value: unknown) => (typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim());

const field = (row: Record<string, unknown>, key: string) =>
  text(row[key] ?? row[key.toLowerCase()] ?? row[key.toUpperCase()]);

async function readStatusFile(): Promise<KosisRefreshStatus> {
  try {
    const raw = await fs.readFile(STATUS_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<KosisRefreshStatus>;
    return { ...emptyStatus(), ...parsed };
  } catch {
    return emptyStatus();
  }
}

async function writeStatus(status: KosisRefreshStatus) {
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

  let lastError = "통계청 목록을 저장할 DB 연결을 찾지 못했습니다.";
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
            has_table_privilege(current_user, 'dp.api_stat_list_kosis', 'INSERT') as can_insert,
            has_table_privilege(current_user, 'dp.api_stat_list_kosis', 'TRUNCATE') as can_truncate,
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

async function readKosisApiKey(client: Client) {
  const result = await client.query(
    `
      select api_key
      from dp.api_source
      where lower(provider) = 'kosis'
        and enabled = true
        and coalesce(api_key, '') <> ''
      order by is_template asc, id asc
      limit 1
    `,
  );
  const apiKey = text(result.rows[0]?.api_key);
  if (!apiKey) {
    throw new Error("통계청 API 인증키가 등록되어 있지 않습니다.");
  }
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

async function fetchList(apiKey: string, vwCd: string, parentListId: string, limiter: MinuteLimiter) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    await limiter.take();
    const params = new URLSearchParams({
      method: "getList",
      apiKey,
      vwCd,
      parentListId,
      format: "json",
      jsonVD: "Y",
    });
    const response = await fetch(`https://kosis.kr/openapi/statisticsList.do?${params.toString()}`, {
      method: "GET",
      cache: "no-store",
    });
    const body = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error("통계청 목록 응답을 해석하지 못했습니다.");
    }

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "err" in parsed) {
      const err = text((parsed as { err?: unknown }).err);
      const errMsg = text((parsed as { errMsg?: unknown }).errMsg) || "통계청 목록 조회에 실패했습니다.";
      if (err === "30") return [] as Record<string, unknown>[];
      if (err === "40" || err === "50") {
        await sleep(err === "40" ? 61_000 : 2_000 * attempt);
        continue;
      }
      throw new Error(errMsg);
    }

    if (Array.isArray(parsed)) {
      return parsed.filter((item) => item && typeof item === "object") as Record<string, unknown>[];
    }
    if (parsed && typeof parsed === "object") {
      return [parsed as Record<string, unknown>];
    }
    return [];
  }
  throw new Error("통계청 호출 한도에 걸려 목록을 가져오지 못했습니다.");
}

async function ensureStaging(client: Client, fresh: boolean) {
  if (fresh) {
    await client.query(`drop table if exists ${DONE_TABLE}`);
    await client.query(`drop table if exists ${STAGING_TABLE}`);
  }
  await client.query(`
    create unlogged table if not exists ${STAGING_TABLE}
    (like dp.api_stat_list_kosis including defaults)
  `);
  await client.query(`
    create table if not exists ${DONE_TABLE} (
      vw_cd text not null,
      parent_id text not null,
      primary key (vw_cd, parent_id)
    )
  `);
}

async function insertRows(client: Client, rows: CatalogRow[]) {
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH) {
    const chunk = rows.slice(offset, offset + INSERT_BATCH);
    await client.query(
      `
        insert into ${STAGING_TABLE} (
          node_id, p_stat_code, stat_code, tree_no, stat_name_no, stat_name,
          cycle, srch_yn, org_name, vw_cd, stat_id, send_de, level_no, full_path, created_at
        )
        select *
        from unnest(
          $1::bigint[],
          $2::varchar[],
          $3::varchar[],
          $4::varchar[],
          $5::varchar[],
          $6::varchar[],
          $7::varchar[],
          $8::bpchar[],
          $9::varchar[],
          $10::varchar[],
          $11::varchar[],
          $12::varchar[],
          $13::int[],
          $14::varchar[],
          $15::timestamp[]
        )
      `,
      [
        chunk.map((row) => row.nodeId),
        chunk.map((row) => row.parentCode),
        chunk.map((row) => row.statCode),
        chunk.map((row) => row.treeNo),
        chunk.map((row) => row.statNameNo),
        chunk.map((row) => row.statName),
        chunk.map(() => null),
        chunk.map((row) => row.srchYn),
        chunk.map(() => ORG_NAME),
        chunk.map((row) => row.vwCd),
        chunk.map((row) => row.statId),
        chunk.map((row) => row.sendDe),
        chunk.map((row) => row.levelNo),
        chunk.map((row) => row.fullPath),
        chunk.map(() => new Date()),
      ],
    );
  }
}

async function markDone(client: Client, vwCd: string, parentListId: string) {
  await client.query(
    `
      insert into ${DONE_TABLE} (vw_cd, parent_id)
      values ($1, $2)
      on conflict do nothing
    `,
    [vwCd, parentListId],
  );
}

async function loadResumeState(client: Client) {
  const rows = await client.query(
    `
      select node_id, p_stat_code, stat_code, tree_no, stat_name, srch_yn, vw_cd, level_no, full_path
      from ${STAGING_TABLE}
    `,
  );
  const done = await client.query(`select vw_cd, parent_id from ${DONE_TABLE}`);
  const doneKeys = new Set(done.rows.map((row) => `${row.vw_cd}::${row.parent_id}`));
  const seen = new Set<string>();
  const queue: FolderTask[] = [];
  let maxNodeId = 0;

  for (const row of rows.rows) {
    const nodeId = Number(row.node_id ?? 0);
    if (nodeId > maxNodeId) maxNodeId = nodeId;
    const vwCd = text(row.vw_cd);
    const statCode = text(row.stat_code);
    const parentCode = text(row.p_stat_code);
    seen.add(`${vwCd}::${parentCode}::${statCode}`);
    if (text(row.srch_yn).toUpperCase() !== "N") continue;
    const parentListId = parentCode === "*" ? "" : statCode;
    const doneKey = `${vwCd}::${parentListId}`;
    if (doneKeys.has(doneKey)) continue;
    queue.push({
      vwCd,
      parentListId,
      parentCode: statCode,
      parentTreeNo: text(row.tree_no),
      parentLevel: Number(row.level_no ?? 0),
      parentPath: text(row.full_path),
      parentIsRoot: parentCode === "*",
    });
  }

  return { queue, seen, maxNodeId, rowCount: rows.rowCount ?? 0, doneCount: done.rowCount ?? 0 };
}

async function swapStaging(client: Client) {
  await client.query("begin");
  try {
    await client.query("truncate table dp.api_stat_list_kosis");
    await client.query(`
      insert into dp.api_stat_list_kosis (
        node_id, p_stat_code, stat_code, tree_no, stat_name_no, stat_name,
        cycle, srch_yn, org_name, vw_cd, stat_id, send_de, level_no, full_path, created_at
      )
      select
        node_id, p_stat_code, stat_code, tree_no, stat_name_no, stat_name,
        cycle, srch_yn, org_name, vw_cd, stat_id, send_de, level_no, full_path, created_at
      from ${STAGING_TABLE}
    `);
    await client.query(`
      select setval(
        'dp.api_stat_list_kosis_node_id_seq',
        coalesce((select max(node_id) from dp.api_stat_list_kosis), 1),
        true
      )
    `);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
  await client.query(`drop table if exists ${DONE_TABLE}`);
  await client.query(`drop table if exists ${STAGING_TABLE}`);
}

function childPath(task: FolderTask, name: string) {
  if (task.parentIsRoot) return `${task.vwCd} > ${name}`;
  return `${task.parentPath} > ${name}`;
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

  const publish = async (patch: Partial<KosisRefreshStatus>) => {
    status = await writeStatus({ ...status, ...patch, state: patch.state ?? status.state });
  };

  try {
    client = await connectWriter(settingId);
    const db = client;
    const apiKey = await readKosisApiKey(db);
    const stagingExists = await db.query(`select to_regclass('${STAGING_TABLE}') as name`);
    const canResume = resume && Boolean(stagingExists.rows[0]?.name);
    await ensureStaging(db, !canResume);

    let queue: FolderTask[] = [];
    let seen = new Set<string>();
    let nextNodeId = 1;
    let calls = canResume ? status.calls : 0;
    let rows = 0;
    let foldersDone = 0;

    if (canResume) {
      const resumed = await loadResumeState(db);
      queue = resumed.queue;
      seen = resumed.seen;
      nextNodeId = resumed.maxNodeId + 1;
      rows = resumed.rowCount;
      foldersDone = resumed.doneCount;
      if (rows === 0) {
        await ensureStaging(db, true);
      }
    }

    if (rows === 0) {
      const roots: CatalogRow[] = VIEWS.map((view, index) => ({
        nodeId: index + 1,
        parentCode: "*",
        statCode: view.vwCd,
        treeNo: view.treeNo,
        statNameNo: `${view.treeNo}. ${view.name}`,
        statName: view.name,
        srchYn: "N",
        vwCd: view.vwCd,
        statId: null,
        sendDe: null,
        levelNo: 0,
        fullPath: view.name,
      }));
      await insertRows(db, roots);
      nextNodeId = roots.length + 1;
      rows = roots.length;
      seen = new Set(roots.map((row) => `${row.vwCd}::*::${row.statCode}`));
      queue = VIEWS.map((view) => ({
        vwCd: view.vwCd,
        parentListId: "",
        parentCode: view.vwCd,
        parentTreeNo: view.treeNo,
        parentLevel: 0,
        parentPath: view.name,
        parentIsRoot: true,
      }));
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
      message: "통계청 목록을 가져오는 중입니다.",
    });

    let active = 0;
    let cursor = 0;
    let failed: Error | null = null;

    const runOne = async (task: FolderTask) => {
      const view = VIEWS.find((item) => item.vwCd === task.vwCd);
      await publish({
        currentView: task.vwCd,
        currentViewName: view?.name ?? task.vwCd,
        viewIndex: Math.max(1, VIEWS.findIndex((item) => item.vwCd === task.vwCd) + 1),
        message: `${view?.name ?? task.vwCd} 목록을 가져오는 중입니다.`,
      });

      const items = await fetchList(apiKey, task.vwCd, task.parentListId, limiter);
      await withWriteLock(async () => {
        calls += 1;
        const pending: CatalogRow[] = [];
        const nextFolders: FolderTask[] = [];

        items.forEach((item, index) => {
          const listId = field(item, "LIST_ID");
          const tableId = field(item, "TBL_ID");
          const isTable = Boolean(tableId);
          const statCode = isTable ? tableId : listId;
          const statName = isTable ? field(item, "TBL_NM") : field(item, "LIST_NM");
          if (!statCode || !statName) return;
          const key = `${task.vwCd}::${task.parentCode}::${statCode}`;
          if (seen.has(key)) return;
          seen.add(key);
          const treeNo = `${task.parentTreeNo}.${index + 1}`;
          const fullPath = childPath(task, statName);
          const row: CatalogRow = {
            nodeId: nextNodeId,
            parentCode: task.parentCode,
            statCode,
            treeNo,
            statNameNo: `${treeNo}. ${statName}`,
            statName,
            srchYn: isTable ? "Y" : "N",
            vwCd: task.vwCd,
            statId: isTable ? field(item, "STAT_ID") || null : null,
            sendDe: isTable ? field(item, "SEND_DE") || null : null,
            levelNo: task.parentLevel + 1,
            fullPath,
          };
          nextNodeId += 1;
          pending.push(row);
          if (!isTable) {
            nextFolders.push({
              vwCd: task.vwCd,
              parentListId: statCode,
              parentCode: statCode,
              parentTreeNo: treeNo,
              parentLevel: row.levelNo,
              parentPath: fullPath,
              parentIsRoot: false,
            });
          }
        });

        if (pending.length > 0) await insertRows(db, pending);
        await markDone(db, task.vwCd, task.parentListId);
        rows += pending.length;
        foldersDone += 1;
        queue.push(...nextFolders);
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
              failed = error instanceof Error ? error : new Error("통계청 목록 최신화에 실패했습니다.");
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
    if (total < VIEWS.length) {
      throw new Error("통계청 목록을 충분히 가져오지 못했습니다.");
    }

    await publish({ message: "가져온 목록을 저장하는 중입니다.", rows: total });
    await swapStaging(db);
    await publish({
      state: "success",
      finishedAt: new Date().toISOString(),
      rows: total,
      foldersQueued: 0,
      message: `통계청 목록 ${total.toLocaleString("ko-KR")}건을 최신화했습니다.`,
      error: null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "통계청 목록 최신화에 실패했습니다.";
    await publish({
      state: "error",
      finishedAt: new Date().toISOString(),
      error: message,
      message,
    });
  } finally {
    globalRefresh.__KOSIS_CATALOG_REFRESH_RUNNING__ = false;
    if (client) {
      try {
        await client.end();
      } catch {
        // ignore
      }
    }
  }
}

export async function getKosisRefreshStatus() {
  const status = await readStatusFile();
  if (status.state === "running" && !globalRefresh.__KOSIS_CATALOG_REFRESH_RUNNING__) {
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

export async function startKosisRefresh(settingId?: number | null) {
  const current = await getKosisRefreshStatus();
  if (globalRefresh.__KOSIS_CATALOG_REFRESH_RUNNING__ || current.state === "running") {
    return current;
  }

  const resume = current.state === "interrupted" || current.state === "error";
  globalRefresh.__KOSIS_CATALOG_REFRESH_RUNNING__ = true;
  const started = await writeStatus({
    ...emptyStatus(),
    state: "running",
    startedAt: new Date().toISOString(),
    calls: resume ? current.calls : 0,
    rows: resume ? current.rows : 0,
    foldersDone: resume ? current.foldersDone : 0,
    message: resume
      ? "통계청 목록 최신화를 이어서 진행합니다."
      : "통계청 목록 최신화를 시작합니다.",
  });

  void runRefresh(settingId, resume).catch(async (error) => {
    const message = error instanceof Error ? error.message : "통계청 목록 최신화에 실패했습니다.";
    globalRefresh.__KOSIS_CATALOG_REFRESH_RUNNING__ = false;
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
