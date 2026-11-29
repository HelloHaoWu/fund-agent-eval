PRAGMA foreign_keys = ON;
PRAGMA application_id = 1178159153;

CREATE TABLE fund_products(fund_code TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
CREATE TABLE fund_series(series TEXT PRIMARY KEY, label TEXT NOT NULL, unit TEXT NOT NULL, data_origin TEXT NOT NULL) STRICT;
CREATE TABLE fund_observations(
      fund_code TEXT NOT NULL REFERENCES fund_products, series TEXT NOT NULL REFERENCES fund_series,
      observation_date TEXT NOT NULL, value ANY NOT NULL,
      PRIMARY KEY(fund_code,series,observation_date)
    ) STRICT;
CREATE TABLE fund_classifications(
      fund_code TEXT NOT NULL REFERENCES fund_products, observation_date TEXT NOT NULL, fund_type TEXT NOT NULL,
      PRIMARY KEY(fund_code,observation_date)
    ) STRICT;
CREATE TABLE fund_observation_origins(
      fund_code TEXT NOT NULL, series TEXT NOT NULL, observation_date TEXT NOT NULL, reported_as_of TEXT, data_origin TEXT NOT NULL,
      PRIMARY KEY(fund_code,series,observation_date),
      FOREIGN KEY(fund_code,series,observation_date) REFERENCES fund_observations
    ) STRICT;
CREATE TABLE company_capture_records (
        capture_id INTEGER PRIMARY KEY, jsonl_line INTEGER NOT NULL, category TEXT NOT NULL,
        tool TEXT NOT NULL, question TEXT NOT NULL, context_json TEXT, source_label TEXT NOT NULL,
        captured_at TEXT NOT NULL, coverage TEXT, has_more INTEGER, incomplete INTEGER
      ) STRICT;
CREATE TABLE company_entities (
        entity_id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, code TEXT, name TEXT NOT NULL
      ) STRICT;
CREATE TABLE company_entity_aliases (
        entity_id TEXT NOT NULL REFERENCES company_entities, alias TEXT NOT NULL, PRIMARY KEY(entity_id,alias)
      ) STRICT;
CREATE TABLE company_selection_members (
        capture_id INTEGER NOT NULL REFERENCES company_capture_records, entity_id TEXT NOT NULL REFERENCES company_entities,
        PRIMARY KEY(capture_id,entity_id)
      ) STRICT;
CREATE TABLE company_observations (
        capture_id INTEGER NOT NULL REFERENCES company_capture_records, pointer TEXT NOT NULL,
        entity_id TEXT REFERENCES company_entities, stream TEXT NOT NULL, field TEXT NOT NULL, label TEXT NOT NULL,
        period TEXT, as_of TEXT, unit TEXT, status TEXT NOT NULL, value_json TEXT NOT NULL,
        source TEXT, raw_report_date TEXT, PRIMARY KEY(capture_id,pointer)
      ) STRICT;
CREATE TABLE company_selection_raw_rows (
        capture_id INTEGER NOT NULL REFERENCES company_capture_records, pointer TEXT NOT NULL,
        entity_id TEXT NOT NULL REFERENCES company_entities, step_seq INTEGER NOT NULL, row_no INTEGER NOT NULL,
        provider_id TEXT, reported_total INTEGER, record_json TEXT NOT NULL, PRIMARY KEY(capture_id,pointer)
      ) STRICT;
CREATE TABLE company_table_rows (
        capture_id INTEGER NOT NULL, pointer TEXT NOT NULL, row_no INTEGER NOT NULL,
        entity_id TEXT NOT NULL REFERENCES company_entities, field TEXT NOT NULL, columns_json TEXT NOT NULL,
        values_json TEXT NOT NULL, units_json TEXT NOT NULL, period TEXT, as_of TEXT, coverage TEXT,
        PRIMARY KEY(capture_id,pointer,row_no),
        FOREIGN KEY(capture_id,pointer) REFERENCES company_observations
      ) STRICT;
CREATE TABLE finhopper_observation_sources(
        fund_code TEXT NOT NULL, series TEXT NOT NULL, observation_date TEXT NOT NULL, original_id TEXT NOT NULL,
        PRIMARY KEY(fund_code,series,observation_date,original_id),
        FOREIGN KEY(fund_code,series,observation_date) REFERENCES fund_observations
      ) STRICT;
CREATE TABLE company_entity_search_sources (
    capture_id INTEGER NOT NULL REFERENCES company_capture_records, entity_id TEXT NOT NULL REFERENCES company_entities,
    pointer TEXT NOT NULL, PRIMARY KEY (capture_id,pointer)
  ) STRICT;
CREATE INDEX fund_classification_by_date ON fund_classifications(observation_date,fund_code);
CREATE INDEX company_observation_lookup ON company_observations(entity_id,stream,field,period,as_of);
CREATE INDEX company_selection_lookup ON company_selection_members(entity_id);
CREATE INDEX company_table_lookup ON company_table_rows(entity_id,field,period);
CREATE VIEW company_resolved_observations AS
        SELECT o.entity_id,e.code,e.name,stream,field,min(label) AS label,period,as_of,unit,
          json_extract(min(value_json), '$') AS value,min(capture_id) AS capture_id
        FROM company_observations o JOIN company_entities e USING(entity_id)
        WHERE status IN ('available','query_confirmed') AND json_type(value_json) IN ('integer','real','text')
          AND (o.stream<>'selection' OR o.source='upstream_http' OR NOT EXISTS (
            SELECT 1 FROM company_observations raw
            WHERE raw.entity_id=o.entity_id AND raw.stream=o.stream AND raw.field=o.field
              AND raw.period IS o.period AND raw.source='upstream_http'
          ))
        GROUP BY o.entity_id,stream,field,period,as_of,unit
        HAVING count(DISTINCT value_json) = 1;
