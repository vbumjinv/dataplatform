import cron, { type ScheduledTask } from "node-cron";
import { Client } from "pg";
import { appendForecastLog } from "../../kospi-forecast/_lib/run-log";
import { executeKospiTabicl } from "./execute";
import { cronForWeekdayTime, readTabiclSchedule, writeTabiclSchedule, type TabiclSchedule } from "./schedule-store";

const LOCK_NS = 8105;
const LOCK_KEY = 0;

type State = {
  initialized: boolean;
  job: ScheduledTask | null;
  running: boolean;
};

const globalState = globalThis as typeof globalThis & { __kospiTabiclScheduler?: State };
const state = globalState.__kospiTabiclScheduler ?? (globalState.__kospiTabiclScheduler = {
  initialized: false,
  job: null,
  running: false,
});

const envClient = () => {
  const url = process.env.DP_DB_URL;
  const database = process.env.DP_DB_NAME;
  const user = process.env.DP_DB_USER;
  const password = process.env.DP_DB_PASSWORD;
  if (!url || !database || !user || !password) return null;
  const normalized = url.startsWith("jdbc:") ? url.replace(/^jdbc:/, "") : url;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) return null;
  parsed.username = user;
  parsed.password = password;
  parsed.pathname = `/${database}`;
  return new Client({ connectionString: parsed.toString(), connectionTimeoutMillis: 5000 });
};

const runSchedule = async (schedule: TabiclSchedule) => {
  if (state.running) return;
  if (!schedule.enabled || !schedule.dbSettingId) return;
  state.running = true;
  const startedAt = new Date().toISOString();
  await writeTabiclSchedule({ lastRunAt: startedAt, lastStatus: "running", lastError: "" });
  const lockClient = envClient();
  let locked = false;
  try {
    if (lockClient) {
      await lockClient.connect();
      const lock = await lockClient.query<{ locked: boolean }>(
        `select pg_try_advisory_lock($1, $2) as locked`,
        [LOCK_NS, LOCK_KEY],
      );
      locked = Boolean(lock.rows[0]?.locked);
      if (!locked) {
        const message = "다른 실행이 진행 중이라 이번 시각은 건너뛰었습니다.";
        await writeTabiclSchedule({ lastStatus: "failure", lastError: message });
        await appendForecastLog({
          timePoint: "TABICL",
          trigger: "schedule",
          target: "",
          llm: false,
          status: "failure",
          startedAt,
          output: message,
          dbSettingId: schedule.dbSettingId,
        });
        return;
      }
    }
    const result = await executeKospiTabicl({
      dbSettingId: schedule.dbSettingId,
      autoDate: true,
    });
    await writeTabiclSchedule({ lastStatus: "success", lastError: "" });
    await appendForecastLog({
      timePoint: "TABICL",
      trigger: "schedule",
      target: result.baseDate,
      llm: false,
      status: "success",
      startedAt,
      output: result.output,
      dbSettingId: schedule.dbSettingId,
    });
    console.log("[kospi-forecast-tabicl] 스케줄 실행 완료");
  } catch (error) {
    const message = error instanceof Error ? error.message : "스케줄 실행에 실패했습니다.";
    await writeTabiclSchedule({ lastStatus: "failure", lastError: message.slice(-500) });
    await appendForecastLog({
      timePoint: "TABICL",
      trigger: "schedule",
      target: "",
      llm: false,
      status: "failure",
      startedAt,
      output: message.slice(-12000),
      dbSettingId: schedule.dbSettingId,
    });
    console.error("[kospi-forecast-tabicl] 스케줄 실패:", message.slice(-500));
  } finally {
    state.running = false;
    if (lockClient) {
      try {
        if (locked) await lockClient.query(`select pg_advisory_unlock($1, $2)`, [LOCK_NS, LOCK_KEY]);
      } catch {
        // ignore unlock errors
      }
      try {
        await lockClient.end();
      } catch {
        // ignore cleanup errors
      }
    }
  }
};

const registerJob = (schedule: TabiclSchedule) => {
  state.job?.stop();
  state.job = null;
  if (!schedule.enabled || !schedule.dbSettingId) return;
  const expression = cronForWeekdayTime(schedule.time);
  if (!cron.validate(expression)) return;
  state.job = cron.schedule(expression, () => {
    void (async () => {
      const latest = await readTabiclSchedule();
      if (latest.enabled && latest.dbSettingId) await runSchedule(latest);
    })();
  }, { timezone: "Asia/Seoul", name: "kospi-forecast-tabicl", noOverlap: true });
};

export const refreshKospiTabiclScheduler = async () => {
  registerJob(await readTabiclSchedule());
  state.initialized = true;
};

export const initializeKospiTabiclScheduler = async () => {
  await refreshKospiTabiclScheduler();
};
