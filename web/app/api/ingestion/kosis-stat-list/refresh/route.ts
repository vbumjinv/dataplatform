import { NextResponse } from "next/server";
import {
  getKosisRefreshStatus,
  startKosisRefresh,
} from "../../_lib/kosis-catalog-refresh";

export const runtime = "nodejs";
export const maxDuration = 60;

const toSettingId = (value: unknown) => {
  const parsed = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
};

export async function GET() {
  try {
    const status = await getKosisRefreshStatus();
    return NextResponse.json({ ok: true, status });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "통계청 목록 최신화 상태를 확인하지 못했습니다.";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  let payload: { dbSettingId?: unknown } = {};
  try {
    payload = (await request.json()) as { dbSettingId?: unknown };
  } catch {
    payload = {};
  }

  try {
    const status = await startKosisRefresh(toSettingId(payload.dbSettingId));
    return NextResponse.json({ ok: true, status });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "통계청 목록 최신화를 시작하지 못했습니다.";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
