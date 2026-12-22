# TabICLv2 코스피 예측 서비스 (tabicl)

DB 테이블에서 입력을 읽어 매 거래일 08:30 KST 에 코스피 t+1~t+5 예측(분위수 21개·상승 확률)을 내고 `dp.kospi_tabicl_pred` 에 적재한다.
C:/kospi_pred/service_5 와 같은 방식이다: 이 폴더 하나로 실행하고, 접속 정보는 `.env` 에 두며, 실행할 때마다 DB 에서 읽는다(파일 저장 없음).
재학습 단계는 없다. 사전학습 체크포인트로 매번 최근 4,096 거래일을 보고 바로 예측한다(파인튜닝 없음).

## 파일
| 파일 | 하는 일 |
|---|---|
| `run_predict.py` | 실행 진입점: 테이블 확인 → 패널 → 예측 → DB 적재(`--dry-run` 이면 화면 출력만) |
| `db.py` | `.env` 로 PostgreSQL 연결, 입력 테이블 읽기(읽기 전용), 출력 테이블 쓰기(같은 기준일·모델 버전은 지우고 넣음) |
| `features.py` | 코스피(krx_kospi_1001 우선, 없으면 krx_kospi_dd_trd)와 변수 22개 정리(주말·휴장 복사·튀는 값) → 08:30 시점 정렬 패널 |
| `model.py` | TabICLv2(학습 창 4,096일·추정기 8·t+h 별로 따로 맞춤) + 보정(분포 폭 scale·상승 확률 로지스틱) |
| `config/model.json` | 모델 버전, 변수 22개(테이블·조건·확정 시각·변환), 코스피 테이블, 출력 테이블 이름. **입력 테이블이 바뀌면 여기만 고친다** |
| `config/calibration.json` | 보정값 |
| `checkpoint/tabicl-regressor-v2-20260212.ckpt` | TabICL 사전학습 체크포인트(110MB). 들어 있으면 인터넷 없이 실행 |
| `.env` / `.env.example` | DB 접속 정보(개발 PC 값) / 양식 |
| `requirements.txt` | 패키지 판 |
| `scheduler/run.sh` · `crontab.example` | 매일 08:30 예약 실행(로그 logs/tabicl.log) |

## 설치(Linux, service_5 와 같은 Python 3.13)
```bash
cd /opt/kospi_pred/tabicl          # 서버 위치에 맞게
python3.13 -m venv .venv           # service_5·service_daily 가상환경과 따로 둔다(pandas·torch 판이 다름)
.venv/bin/python -m pip install -r requirements.txt
chmod 600 .env                     # 서버 계정이 다르면 DP_DB_* 값을 바꾼다
```
- Linux 에서 `torch==2.15.0` 은 PyPI 기본판(GPU 라이브러리 포함, 수 GB)이 깔린다. 용량을 줄이려면 먼저
  `.venv/bin/python -m pip install torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu` 를 실행한 뒤 위 설치를 한다.
- DB 에 입력 테이블 23개와 출력 테이블 `dp.kospi_tabicl_pred` 가 있어야 하고(개발 DB 에는 모두 있음), 계정에 입력 읽기·출력 쓰기(DELETE·INSERT) 권한이 있어야 한다.

## 실행
```bash
.venv/bin/python -B run_predict.py                    # 운영: 오늘 예측(기준일 = 오늘 전 마지막 거래일)을 dp.kospi_tabicl_pred 에 적재
.venv/bin/python -B run_predict.py --dry-run          # 저장 없이 화면 출력만(점검용)
.venv/bin/python -B run_predict.py --date 2026-11-30                  # 지난 기준일 다시 내기
.venv/bin/python -B run_predict.py --start 2026-11-30 --end 2026-12-17   # 기간 다시 내기(각 기준일 다음 거래일 08:30 에 낸 것처럼)
```
- 예약: `scheduler/crontab.example` 의 줄을 `crontab -e` 에 등록(평일 08:30 KST, `scheduler/run.sh` → `run_predict.py`). 로그 `logs/tabicl.log`, 실패하면 종료 코드 1·로그 마지막 줄에 이유.
- 자원(2026-12-18 시험, CPU): 1회 4~9분, 메모리 최대 약 6GB. service_5 W2 도 08:30 에 돌므로 메모리가 모자라면 이 작업을 08:40 등으로 늦춰도 결과는 같다(입력은 늘 08:30 기준).
- 08:30 전에 전날 코스피 종가(krx_kospi_1001, 매일 20:10 적재)와 미국 장 마감 값(yfinance_*)이 적재돼 있어야 한다. 기준일 종가가 없으면 멈춘다.
- 휴장일에 실행하면 직전 거래일을 다시 예측해 같은 행을 덮어쓴다(값은 같음).

## 출력(dp.kospi_tabicl_pred, 기준일당 5행)
`base_dd · horizon · target_dd · model_version · quantiles(jsonb 21개, 기준일 종가 대비 누적 로그수익률) · yhat_probability(상승 확률) · load_dtm`
화면: 방향 = 상승 확률 ≥0.60 상승·≤0.40 하락·사이 중립, 예상 수익률 = exp(quantiles->>'0.50') − 1, 예상 범위 = '0.10'~'0.90'.
