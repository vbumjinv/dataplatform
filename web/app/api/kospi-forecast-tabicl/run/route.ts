import { NextResponse } from "next/server";
import { appendForecastLog } from "../../kospi-forecast/_lib/run-log";
import { executeKospiTabicl, resolveForecastDate } from "../_lib/execute";

export const runtime = "nodejs";
export const maxDuration = 3600;

type RunBody = {
  baseDate?: string;
  autoDate?: boolean;
  dbSettingId?: number | string | null;
};

export async function POST(request: Request) {
  let body: RunBody = {};
  try {
    body = (await request.json()) as RunBody;
  } catch {
    body = {};
  }

  const requestedDate = resolveForecastDate(body.baseDate);
  const followClock = body.autoDate === true;
  if (!followClock && !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
    return NextResponse.json({ ok: false, error: "기준일을 YYYY-MM-DD 형식으로 입력하세요." }, { status: 400 });
  }
  const settingId = Number(body.dbSettingId);
  if (!Number.isFinite(settingId) || settingId <= 0) {
    return NextResponse.json({ ok: false, error: "DB 연결을 선택하세요." }, { status: 400 });
  }

  const startedAt = new Date().toISOString();
  try {
    const result = await executeKospiTabicl({
      baseDate: followClock ? "" : requestedDate,
      autoDate: followClock,
      dbSettingId: Math.trunc(settingId),
    });
    const saved = await appendForecastLog({
      timePoint: "TABICL",
      trigger: "manual",
      target: result.baseDate,
      llm: false,
      status: "success",
      startedAt,
      output: result.output,
      dbSettingId: Math.trunc(settingId),
    });
    return NextResponse.json({ ok: true, ...result, logError: saved.dbError });
  } catch (error) {
    const message = error instanceof Error ? error.message : "TabICL 예측 실행에 실패했습니다.";
    const saved = await appendForecastLog({
      timePoint: "TABICL",
      trigger: "manual",
      target: "",
      llm: false,
      status: "failure",
      startedAt,
      output: message.slice(-12000),
      dbSettingId: Math.trunc(settingId),
    });
    if (saved.dbError) console.error("[kospi-forecast-tabicl] 실패 로그 DB 저장:", saved.dbError);
    return NextResponse.json({ ok: false, error: message.slice(-4000), logError: saved.dbError }, { status: 500 });
  }
}
