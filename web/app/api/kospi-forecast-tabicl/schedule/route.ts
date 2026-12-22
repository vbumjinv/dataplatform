import { NextResponse } from "next/server";
import { readTabiclSchedule, writeTabiclSchedule } from "../_lib/schedule-store";
import { initializeKospiTabiclScheduler, refreshKospiTabiclScheduler } from "../_lib/scheduler";

export const runtime = "nodejs";

type Body = {
  enabled?: boolean;
  time?: string;
  dbSettingId?: number | string | null;
};

export async function GET() {
  await initializeKospiTabiclScheduler();
  const schedule = await readTabiclSchedule();
  return NextResponse.json({ ok: true, schedule });
}

export async function PUT(request: Request) {
  await initializeKospiTabiclScheduler();
  let body: Body = {};
  try {
    body = (await request.json()) as Body;
  } catch {
    body = {};
  }
  const time = typeof body.time === "string" ? body.time.trim() : "";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return NextResponse.json({ ok: false, error: "스케줄 시각은 HH:mm 형식이어야 합니다." }, { status: 400 });
  }
  const settingId = Number(body.dbSettingId);
  const dbSettingId = Number.isFinite(settingId) && settingId > 0 ? Math.trunc(settingId) : null;
  if (body.enabled && !dbSettingId) {
    return NextResponse.json({ ok: false, error: "스케줄을 켜려면 DB 연결을 선택하세요." }, { status: 400 });
  }
  const schedule = await writeTabiclSchedule({
    enabled: Boolean(body.enabled),
    time,
    dbSettingId,
  });
  await refreshKospiTabiclScheduler();
  return NextResponse.json({ ok: true, schedule });
}
