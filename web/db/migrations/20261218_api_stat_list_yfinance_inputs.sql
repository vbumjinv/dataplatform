-- yfinance API 등록 목록에 반도체, ETF, 변동성 지수, 증권 ETF를 추가한다.
SET client_encoding TO 'UTF8';

INSERT INTO dp.api_stat_list_yfinance
  (ticker, item_name, category_name, cycle, srch_yn, category_sort, item_sort)
VALUES
  ('^GVZ',      '금 변동성',                      '지수',   'D', 'Y', 1,  14),
  ('^VIX9D',    'VIX 9일',                        '지수',   'D', 'Y', 1,  15),
  ('^VIX3M',    'VIX 3개월',                      '지수',   'D', 'Y', 1,  16),
  ('^SKEW',     'CBOE SKEW',                      '지수',   'D', 'Y', 1,  17),
  ('ASML',      'ASML',                           '반도체', 'D', 'Y', 11, 2),
  ('MU',        '마이크론',                       '반도체', 'D', 'Y', 11, 3),
  ('INTC',      '인텔',                           '반도체', 'D', 'Y', 11, 4),
  ('LRCX',      '램리서치',                       '반도체', 'D', 'Y', 11, 5),
  ('XLB',       '소재 ETF',                       'ETF',    'D', 'Y', 12, 4),
  ('SOXX',      '반도체 ETF(iShares)',            'ETF',    'D', 'Y', 12, 5),
  ('EWY',       'iShares 한국 ETF(미국 상장)',    'ETF',    'D', 'Y', 12, 6),
  ('102970.KS', 'KODEX 증권',                     '증권',   'D', 'Y', 13, 1)
ON CONFLICT (ticker) DO UPDATE
SET
  item_name = EXCLUDED.item_name,
  category_name = EXCLUDED.category_name,
  cycle = EXCLUDED.cycle,
  srch_yn = EXCLUDED.srch_yn,
  category_sort = EXCLUDED.category_sort,
  item_sort = EXCLUDED.item_sort;
