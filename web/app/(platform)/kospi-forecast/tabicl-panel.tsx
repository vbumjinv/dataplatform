"use client";

import { useCallback, useEffect, useState } from "react";
import { formatStamp, pointForRunDay, suggestedRun } from "./tabicl-dates";

const DB_SETTING_STORAGE_KEY = "ingestion-selected-db-setting-id";

type DbSetting = { id: number; settingName: string };

type Schedule = {
  enabled: boolean;
  time: string;
  dbSettingId: number | null;
  lastRunAt?: string;
  lastStatus?: "success" | "failure" | "running";
  lastError?: string;
};

type RunLog = {
  id: string;
  timePoint: string;
  trigger: "manual" | "schedule";
  target: string;
  status: "success" | "failure";
  startedAt: string;
  output: string;
};

type PredRow = {
  horizon: number;
  targetDate: string;
  probability: number | null;
  direction: string;
  expectedReturn: number | null;
  rangeLow: number | null;
  rangeHigh: number | null;
};

const formatRunAt = (value?: string) => {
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

const formatPct = (value: number | null) => {
  if (value == null) return "—";
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;
};

export default function TabiclPanel() {
  const [runDay, setRunDay] = useState(() => suggestedRun().runDay);
  const [dbSettings, setDbSettings] = useState<DbSetting[]>([]);
  const [dbSettingId, setDbSettingId] = useState("");
  const [dbSettingsError, setDbSettingsError] = useState("");
  const [schedule, setSchedule] = useState<Schedule>({ enabled: false, time: "08:30", dbSettingId: null });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [logs, setLogs] = useState<RunLog[]>([]);
  const [logError, setLogError] = useState("");
  const [pythonStatus, setPythonStatus] = useState("");
  const [selectedLogId, setSelectedLogId] = useState("");
  const [baseDate, setBaseDate] = useState("");
  const [rows, setRows] = useState<PredRow[]>([]);

  const point = pointForRunDay(runDay);
  const enabled = Boolean(point.at) && Date.now() >= new Date(point.at).getTime();

  const fetchDbSettings = useCallback(async () => {
    setDbSettingsError("");
    try {
      const response = await fetch("/api/db/settings", { cache: "no-store" });
      const payload = (await response.json()) as { ok?: boolean; settings?: DbSetting[]; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error || "DB 설정 목록을 불러오지 못했습니다.");
      const options = (payload.settings ?? []).filter(
        (item) => Number.isFinite(item.id) && item.id > 0 && typeof item.settingName === "string",
      );
      setDbSettings(options);
      if (options.length === 0) {
        setDbSettingId("");
        setDbSettingsError("DB 설정이 없습니다. 먼저 DB 설정에서 등록하세요.");
        return;
      }
      setDbSettingId((prev) => {
        const saved = window.localStorage.getItem(DB_SETTING_STORAGE_KEY);
        if (saved && options.some((item) => String(item.id) === saved)) return saved;
        if (prev && options.some((item) => String(item.id) === prev)) return prev;
        return String(options[0].id);
      });
    } catch (loadError) {
      setDbSettings([]);
      setDbSettingId("");
      setDbSettingsError(loadError instanceof Error ? loadError.message : "DB 설정 목록을 불러오지 못했습니다.");
    }
  }, []);

  const fetchLogs = useCallback(async (selectLatest = false) => {
    if (!dbSettingId) return;
    const response = await fetch(`/api/kospi-forecast/logs?dbSettingId=${dbSettingId}`, { cache: "no-store" });
    const payload = (await response.json()) as { ok?: boolean; logs?: RunLog[]; error?: string };
    if (!response.ok || !payload.ok) {
      setLogError(payload.error || "수행 로그를 불러오지 못했습니다.");
      return;
    }
    setLogError("");
    const next = (payload.logs ?? []).filter((log) => log.timePoint === "TABICL");
    setLogs(next);
    setSelectedLogId((prev) =>
      selectLatest || !prev || !next.some((item) => item.id === prev) ? next[0]?.id ?? "" : prev,
    );
  }, [dbSettingId]);

  const fetchPredictions = useCallback(async () => {
    if (!dbSettingId) return;
    const response = await fetch(`/api/kospi-forecast-tabicl/predictions?dbSettingId=${dbSettingId}`, { cache: "no-store" });
    const payload = (await response.json()) as { ok?: boolean; baseDate?: string; rows?: PredRow[]; error?: string };
    if (!response.ok || !payload.ok) {
      setError(payload.error || "예측 결과를 불러오지 못했습니다.");
      return;
    }
    setBaseDate(payload.baseDate ?? "");
    setRows(payload.rows ?? []);
  }, [dbSettingId]);

  const fetchPythonStatus = useCallback(async () => {
    const response = await fetch("/api/kospi-forecast-tabicl/python", { cache: "no-store" });
    const payload = (await response.json()) as {
      executable?: string;
      command?: string;
      venv?: boolean;
      exchangeCalendars?: boolean;
      tabicl?: boolean;
      checkpoint?: boolean;
      error?: string;
    };
    if (!response.ok || payload.error) {
      setPythonStatus(payload.error || "TabICL 예측 파이썬을 확인하지 못했습니다.");
      return;
    }
    const where = payload.venv ? "가상환경" : "시스템 파이썬";
    const calendar = payload.exchangeCalendars ? "exchange_calendars 있음" : "exchange_calendars 없음";
    const model = payload.tabicl ? "tabicl 있음" : "tabicl 없음";
    const checkpoint = payload.checkpoint ? "체크포인트 있음" : "체크포인트 없음";
    setPythonStatus(`${where} · ${payload.executable || payload.command || ""} · ${calendar} · ${model} · ${checkpoint}`);
  }, []);

  const fetchSchedule = useCallback(async () => {
    const response = await fetch("/api/kospi-forecast-tabicl/schedule", { cache: "no-store" });
    const payload = (await response.json()) as { ok?: boolean; schedule?: Schedule; error?: string };
    if (!response.ok || !payload.ok || !payload.schedule) {
      throw new Error(payload.error || "스케줄을 불러오지 못했습니다.");
    }
    setSchedule(payload.schedule);
  }, []);

  useEffect(() => {
    void fetchDbSettings();
    void fetchPythonStatus();
    void fetchSchedule().catch((loadError: unknown) => {
      setDbSettingsError(loadError instanceof Error ? loadError.message : "스케줄을 불러오지 못했습니다.");
    });
  }, [fetchDbSettings, fetchPythonStatus, fetchSchedule]);

  useEffect(() => {
    void fetchLogs();
    void fetchPredictions();
  }, [fetchLogs, fetchPredictions]);

  useEffect(() => {
    if (!dbSettingId) return;
    window.localStorage.setItem(DB_SETTING_STORAGE_KEY, dbSettingId);
  }, [dbSettingId]);

  const selectedLog = logs.find((log) => log.id === selectedLogId) ?? logs[0];

  const saveSchedule = async (patch: Partial<Schedule>) => {
    const next = { ...schedule, ...patch };
    const response = await fetch("/api/kospi-forecast-tabicl/schedule", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: next.enabled,
        time: next.time,
        dbSettingId: Number(dbSettingId),
      }),
    });
    const payload = (await response.json()) as { ok?: boolean; schedule?: Schedule; error?: string };
    if (!response.ok || !payload.ok || !payload.schedule) throw new Error(payload.error || "스케줄을 저장하지 못했습니다.");
    setSchedule(payload.schedule);
  };

  const runForecast = async () => {
    const followClock = runDay === suggestedRun().runDay;
    setRunning(true);
    setError("");
    try {
      const response = await fetch("/api/kospi-forecast-tabicl/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseDate: point.base,
          autoDate: followClock,
          dbSettingId: Number(dbSettingId),
        }),
      });
      const payload = (await response.json()) as { ok?: boolean; error?: string; logError?: string | null };
      if (payload.logError) setLogError(payload.logError);
      if (!response.ok || !payload.ok) throw new Error(payload.error || "예측 실행에 실패했습니다.");
      await fetchLogs(true);
      await fetchPredictions();
      await fetchSchedule();
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : "예측 실행에 실패했습니다.");
      await fetchLogs(true);
    } finally {
      setRunning(false);
    }
  };

  const lastLabel =
    schedule.lastStatus === "success"
      ? "마지막 자동 실행 성공"
      : schedule.lastStatus === "failure"
        ? "마지막 자동 실행 실패"
        : schedule.lastStatus === "running"
          ? "자동 실행 중"
          : "";

  return (
    <>
      <section className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-semibold tracking-wide text-slate-400">KOSPI · TabICL</p>
            <h2 className="mt-1 text-2xl font-semibold text-slate-900">기준일 뒤 1~5거래일</h2>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-500">
              평일 08:30에 기준일 종가 대비 다음 1~5거래일 예측을 저장합니다. 재학습은 없습니다.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-2">
            <span className="text-xs font-semibold text-slate-600">DB 연결</span>
            <select
              value={dbSettingId}
              onChange={(event) => setDbSettingId(event.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 outline-none"
              disabled={dbSettings.length === 0}
            >
              {dbSettings.length === 0 ? <option value="">설정 없음</option> : null}
              {dbSettings.map((item) => (
                <option key={item.id} value={String(item.id)}>
                  {item.settingName}
                </option>
              ))}
            </select>
          </label>
        </div>
        {dbSettingsError ? <p className="mt-3 text-xs text-rose-600">{dbSettingsError}</p> : null}
        {pythonStatus ? <p className="mt-3 text-xs text-slate-500">예측 실행: {pythonStatus}</p> : null}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-slate-500">실행일을 바꾸면 그 전 마지막 거래일이 기준일이 됩니다.</p>
          <button
            type="button"
            onClick={() => {
              setRunDay(suggestedRun().runDay);
              void fetchLogs();
              void fetchPredictions();
              void fetchPythonStatus();
              void fetchSchedule().catch((loadError: unknown) => {
                setDbSettingsError(loadError instanceof Error ? loadError.message : "스케줄을 불러오지 못했습니다.");
              });
            }}
            className="rounded-full border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            새로고침
          </button>
        </div>
      </section>

      <section className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="h-1.5 rounded-full bg-gradient-to-r from-violet-500 to-indigo-600" />
        <div className="mt-4 flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-slate-900 px-2 py-0.5 text-xs font-semibold text-white">08:30</span>
              <h3 className="text-base font-semibold text-slate-900">미국장 마감 이후</h3>
            </div>
            <p className="mt-2 text-sm text-slate-500">기준일 다음 거래일 08:30까지 확정된 자료로 1~5거래일을 예측합니다.</p>
          </div>
          <span
            className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${
              enabled ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500"
            }`}
          >
            {enabled ? "실행 가능" : "시각 전"}
          </span>
        </div>
        <label className="mt-4 block max-w-xs space-y-1 text-xs font-semibold text-slate-600">
          실행일
          <input
            type="date"
            value={runDay}
            onChange={(event) => setRunDay(event.target.value)}
            className="block w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-normal text-slate-800"
          />
        </label>
        <p className="mt-2 text-xs text-slate-400">
          기준일 {point.base || "—"} · 대상일 {point.targets[0] || "—"} ~ {point.targets[4] || "—"} · 기준 시각{" "}
          {formatStamp(point.at) || "날짜를 확인하세요"}
        </p>
        <button
          type="button"
          onClick={() => void runForecast()}
          disabled={running || !enabled || !dbSettingId || !point.base}
          className="mt-5 inline-flex h-11 w-full max-w-xs items-center justify-center rounded-2xl bg-slate-900 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {running ? "예측 실행 중…" : "실행"}
        </button>
        <div className="mt-4 max-w-md space-y-3 rounded-2xl bg-slate-50 p-3">
          <div className="flex items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
              <input
                type="checkbox"
                checked={schedule.enabled}
                onChange={(event) => {
                  void saveSchedule({ enabled: event.target.checked }).catch((saveError: unknown) => {
                    setError(saveError instanceof Error ? saveError.message : "스케줄을 저장하지 못했습니다.");
                  });
                }}
                className="h-4 w-4 rounded border-slate-300"
              />
              평일 자동 실행
            </label>
            <input
              type="time"
              value={schedule.time}
              onChange={(event) => setSchedule((prev) => ({ ...prev, time: event.target.value }))}
              onBlur={(event) => {
                void saveSchedule({ time: event.target.value, enabled: schedule.enabled }).catch((saveError: unknown) => {
                  setError(saveError instanceof Error ? saveError.message : "스케줄을 저장하지 못했습니다.");
                });
              }}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-sm text-slate-700"
            />
          </div>
          {lastLabel ? (
            <p className={`text-xs ${schedule.lastStatus === "failure" ? "text-rose-600" : "text-slate-500"}`}>
              {lastLabel}
              {formatRunAt(schedule.lastRunAt) ? ` · ${formatRunAt(schedule.lastRunAt)}` : ""}
            </p>
          ) : (
            <p className="text-xs text-slate-400">켜 두면 평일 이 시각에 그날 기준일로 예측합니다.</p>
          )}
          {schedule.lastStatus === "failure" && schedule.lastError ? (
            <p className="line-clamp-3 text-xs text-rose-600">{schedule.lastError}</p>
          ) : null}
        </div>
        {error ? <p className="mt-3 line-clamp-3 whitespace-pre-wrap text-xs text-rose-600">{error}</p> : null}
      </section>

      <section className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm">
        <h3 className="text-lg font-semibold text-slate-900">최근 예측</h3>
        <p className="mt-1 text-sm text-slate-500">
          {baseDate ? `기준일 ${baseDate}` : "저장된 예측이 없습니다."}
        </p>
        {rows.length > 0 ? (
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="py-2 pr-4 font-semibold">구간</th>
                  <th className="py-2 pr-4 font-semibold">대상일</th>
                  <th className="py-2 pr-4 font-semibold">방향</th>
                  <th className="py-2 pr-4 font-semibold">상승 확률</th>
                  <th className="py-2 pr-4 font-semibold">예상 수익률</th>
                  <th className="py-2 font-semibold">예상 범위</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.horizon} className="border-t border-slate-100 text-slate-700">
                    <td className="py-2 pr-4">t+{row.horizon}</td>
                    <td className="py-2 pr-4">{row.targetDate}</td>
                    <td className="py-2 pr-4">{row.direction || "—"}</td>
                    <td className="py-2 pr-4">{row.probability == null ? "—" : `${(row.probability * 100).toFixed(1)}%`}</td>
                    <td className="py-2 pr-4">{formatPct(row.expectedReturn)}</td>
                    <td className="py-2">
                      {formatPct(row.rangeLow)} ~ {formatPct(row.rangeHigh)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      <section className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm">
        <div>
          <h3 className="text-lg font-semibold text-slate-900">수행 로그</h3>
          <p className="mt-1 text-sm text-slate-500">TabICL 수동 실행과 자동 실행이 시간순으로 남습니다.</p>
        </div>
        {logError ? <p className="mt-4 text-sm text-rose-600">{logError}</p> : null}
        {logs.length === 0 ? (
          <p className="mt-6 text-sm text-slate-400">아직 수행 로그가 없습니다.</p>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
            <div className="max-h-[28rem] space-y-2 overflow-auto pr-1">
              {logs.map((log) => (
                <button
                  key={log.id}
                  type="button"
                  onClick={() => setSelectedLogId(log.id)}
                  className={`block w-full rounded-2xl border px-3 py-3 text-left ${
                    log.id === selectedLog?.id ? "border-slate-900 bg-slate-50" : "border-slate-200 hover:bg-slate-50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900">
                      {log.trigger === "schedule" ? "자동" : "수동"}
                    </span>
                    <span className={`text-xs font-semibold ${log.status === "success" ? "text-emerald-700" : "text-rose-600"}`}>
                      {log.status === "success" ? "성공" : "실패"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    {formatRunAt(log.startedAt)}
                    {log.target ? ` · 기준일 ${log.target}` : ""}
                  </p>
                </button>
              ))}
            </div>
            <pre className="max-h-[28rem] overflow-auto rounded-2xl bg-slate-950 p-4 text-xs leading-5 text-slate-100">
              {selectedLog?.output || "로그를 선택하세요."}
            </pre>
          </div>
        )}
      </section>
    </>
  );
}
