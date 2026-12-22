import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { resolveDbConfig } from "../../db/_lib/connection";
import { resolveNewsDateToken } from "../../ingestion/_lib/news-date-token";

const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

const resolveWebDir = () => {
  if (existsSync(path.join(process.cwd(), "scripts", "kospi-forecast-tabicl", "run_predict.py"))) return process.cwd();
  return path.join(process.cwd(), "web");
};

const SCRIPT_DIR = path.join(resolveWebDir(), "scripts", "kospi-forecast-tabicl");
const SCRIPT_PATH = path.join(SCRIPT_DIR, "run_predict.py");
const CHECKPOINT_PATH = path.join(SCRIPT_DIR, "checkpoint", "tabicl-regressor-v2-20260212.ckpt");

const pythonExecutable = () => {
  if (process.env.KOSPI_TABICL_PYTHON) return process.env.KOSPI_TABICL_PYTHON;
  const windowsPython = path.join(SCRIPT_DIR, ".venv", "Scripts", "python.exe");
  const linuxPython = path.join(SCRIPT_DIR, ".venv", "bin", "python");
  if (existsSync(windowsPython)) return windowsPython;
  if (existsSync(linuxPython)) return linuxPython;
  return "python";
};

export type ForecastPythonStatus = {
  command: string;
  executable: string;
  venv: boolean;
  exchangeCalendars: boolean;
  tabicl: boolean;
  checkpoint: boolean;
  error: string;
};

export const inspectForecastPython = () =>
  new Promise<ForecastPythonStatus>((resolve) => {
    const command = pythonExecutable();
    const child = spawn(
      command,
      [
        "-c",
        "import sys,importlib.util; print(sys.executable); print('yes' if sys.prefix != sys.base_prefix else 'no'); print('yes' if importlib.util.find_spec('exchange_calendars') else 'no'); print('yes' if importlib.util.find_spec('tabicl') and importlib.util.find_spec('torch') else 'no')",
      ],
      { cwd: SCRIPT_DIR, env: process.env, windowsHide: true },
    );
    const chunks: string[] = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => chunks.push(String(chunk)));
    child.stderr.on("data", (chunk) => chunks.push(String(chunk)));
    const timer = setTimeout(() => {
      child.kill();
      resolve({
        command,
        executable: "",
        venv: false,
        exchangeCalendars: false,
        tabicl: false,
        checkpoint: existsSync(CHECKPOINT_PATH),
        error: "파이썬 확인 시간이 초과되었습니다.",
      });
    }, 8000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        command,
        executable: "",
        venv: false,
        exchangeCalendars: false,
        tabicl: false,
        checkpoint: existsSync(CHECKPOINT_PATH),
        error: error.message,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const lines = chunks.join("").trim().split(/\r?\n/).filter(Boolean);
      const executable = lines[0] ?? "";
      const venv = lines[1] === "yes";
      const exchangeCalendars = lines[2] === "yes";
      const tabicl = lines[3] === "yes";
      const checkpoint = existsSync(CHECKPOINT_PATH);
      if (code !== 0 || !executable) {
        resolve({
          command,
          executable,
          venv,
          exchangeCalendars,
          tabicl,
          checkpoint,
          error: lines.slice(executable ? 1 : 0).join("\n") || `파이썬 확인 실패 (${code})`,
        });
        return;
      }
      resolve({
        command,
        executable,
        venv,
        exchangeCalendars,
        tabicl,
        checkpoint,
        error: checkpoint ? "" : "TabICL 체크포인트 파일이 없습니다.",
      });
    });
  });

const runPython = (args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(pythonExecutable(), args, {
      cwd: SCRIPT_DIR,
      env,
      windowsHide: true,
    });
    const chunks: string[] = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => chunks.push(String(chunk)));
    child.stderr.on("data", (chunk) => chunks.push(String(chunk)));
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      const output = chunks.join("").trim();
      if (code === 0) resolve(output);
      else reject(new Error(output || `TabICL 예측 Python 실행 실패 (${code})`));
    });
  });

const forecastEnv = (db: { url: string; database: string; user: string; password: string }) => ({
  ...process.env,
  DP_DB_URL: db.url,
  DP_DB_NAME: db.database,
  DP_DB_USER: db.user,
  DP_DB_PASSWORD: db.password,
  DP_DB_SCHEMA: process.env.DP_DB_SCHEMA || "dp",
  PYTHONIOENCODING: "utf-8",
  PYTHONUTF8: "1",
});

export const resolveForecastDate = (value: unknown) => {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  return resolveNewsDateToken(raw) ?? raw;
};

export const executeKospiTabicl = async (input: {
  baseDate?: string;
  dbSettingId: number;
  autoDate?: boolean;
}) => {
  if (!existsSync(SCRIPT_PATH)) throw new Error("TabICL 예측 소스를 찾지 못했습니다.");
  if (!existsSync(CHECKPOINT_PATH)) throw new Error("TabICL 체크포인트 파일이 없습니다.");
  const baseDate = input.autoDate ? "" : resolveForecastDate(input.baseDate);
  if (!input.autoDate && !isDate(baseDate)) {
    throw new Error("기준일을 YYYY-MM-DD 형식으로 입력하세요.");
  }
  const db = await resolveDbConfig({ settingId: input.dbSettingId });
  if (!db) throw new Error("선택한 DB 연결 설정을 찾을 수 없습니다.");

  const args = ["-B", SCRIPT_PATH];
  if (baseDate) args.push("--date", baseDate);

  const output = await runPython(args, forecastEnv(db));
  const found = output.match(/기준일\s+(\d{4}-\d{2}-\d{2})/);
  return {
    baseDate: found?.[1] ?? baseDate,
    output: output.slice(-12000),
  };
};
