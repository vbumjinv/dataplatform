import sessions from "./xkrx-sessions.json";

const LIST = sessions as string[];

const seoulParts = (now: Date) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "00";
  return {
    date: `${pick("year")}-${pick("month")}-${pick("day")}`,
    minutes: Number(pick("hour")) * 60 + Number(pick("minute")),
  };
};

const addDays = (iso: string, days: number) => {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
};

const previousSession = (iso: string) => {
  let low = 0;
  let high = LIST.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (LIST[mid] < iso) low = mid + 1;
    else high = mid;
  }
  return low === 0 ? "" : LIST[low - 1];
};

const nextSessions = (base: string, count: number) => {
  const index = LIST.indexOf(base);
  if (index < 0) return [];
  return LIST.slice(index + 1, index + 1 + count);
};

export type TabiclDate = { runDay: string; at: string; base: string; targets: string[] };

export const pointForRunDay = (runDay: string): TabiclDate => {
  const base = runDay ? previousSession(runDay) : "";
  return {
    runDay,
    at: runDay ? `${runDay}T08:30:00+09:00` : "",
    base,
    targets: base ? nextSessions(base, 5) : [],
  };
};

export const suggestedRun = (now = new Date()): TabiclDate => {
  const seoul = seoulParts(now);
  const runDay = seoul.minutes >= 8 * 60 + 30 ? seoul.date : addDays(seoul.date, -1);
  return pointForRunDay(runDay);
};

export const formatStamp = (value: string) => {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Seoul",
  }).format(date);
};
