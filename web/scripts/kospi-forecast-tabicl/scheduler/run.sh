#!/usr/bin/env bash
# TabICLv2 매일 예측 예약 실행 — cron 이 08:30 KST 에 부른다. 기준일 = 오늘 전 마지막 거래일, 결과를 dp.kospi_tabicl_pred 에 적재.
# 로그: logs/tabicl.log(이어 씀). 종료 코드 0 정상, 1 실패(DB 연결·테이블 없음·기준일 종가 없음 등 — 로그 마지막 줄에 이유).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
export TZ=Asia/Seoul PYTHONIOENCODING=utf-8 PYTHONUTF8=1
PY="${TABICL_PYTHON:-.venv/bin/python}"
mkdir -p logs
{ echo "=== $(date '+%F %T %Z') 시작"; "$PY" -B run_predict.py "$@"; echo "=== $(date '+%F %T %Z') 끝"; } >>logs/tabicl.log 2>&1
