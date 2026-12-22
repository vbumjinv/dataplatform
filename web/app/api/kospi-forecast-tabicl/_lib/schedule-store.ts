import { promises as fs } from "node:fs";
import path from "node:path";

export type TabiclSchedule = {
  enabled: boolean;
  time: string;
  dbSettingId: number | null;
  lastRunAt?: string;
  lastStatus?: "success" | "failure" | "running";
  lastError?: string;
};

const DEFAULT_TIME = "08:30";

const webDir = () => (path.basename(process.cwd()) === "web" ? process.cwd() : path.join(process.cwd(), "web"));
const DATA_FILE = path.join(webDir(), "data", "kospi-forecast-tabicl", "schedule.json");

const isTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

const emptySchedule = (): TabiclSchedule => ({
  enabled: false,
  time: DEFAULT_TIME,
  dbSettingId: null,
});

const normalize = (raw: Partial<TabiclSchedule> | undefined): TabiclSchedule => {
  const base = emptySchedule();
  const settingId = Number(raw?.dbSettingId);
  return {
    enabled: Boolean(raw?.enabled),
    time: typeof raw?.time === "string" && isTime(raw.time) ? raw.time : base.time,
    dbSettingId: Number.isFinite(settingId) && settingId > 0 ? Math.trunc(settingId) : null,
    lastRunAt: typeof raw?.lastRunAt === "string" ? raw.lastRunAt : undefined,
    lastStatus:
      raw?.lastStatus === "success" || raw?.lastStatus === "failure" || raw?.lastStatus === "running"
        ? raw.lastStatus
        : undefined,
    lastError: typeof raw?.lastError === "string" ? raw.lastError : undefined,
  };
};

export const readTabiclSchedule = async () => {
  try {
    const parsed = JSON.parse(await fs.readFile(DATA_FILE, "utf8")) as Partial<TabiclSchedule>;
    return normalize(parsed);
  } catch {
    return emptySchedule();
  }
};

export const writeTabiclSchedule = async (patch: Partial<TabiclSchedule>) => {
  const current = await readTabiclSchedule();
  const next = normalize({ ...current, ...patch });
  await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
  await fs.writeFile(DATA_FILE, JSON.stringify(next, null, 2), "utf8");
  return next;
};

export const cronForWeekdayTime = (time: string) => {
  const [hour, minute] = time.split(":");
  return `${Number(minute)} ${Number(hour)} * * 1-5`;
};
