# Exceptions report — run `demo`

Generated 2026-11-04T22:49:57+00:00 · golden records `golden_records.csv` (5 rows, sha256 ba84a518a16a…)

| Decision | Documents |
|---|---|
| AUTO_APPROVED | 1 |
| APPROVED_WITH_NOTES | 1 |
| HUMAN_REVIEW | 1 |
| REJECTED | 0 |

## Documents

| Document | Type | Decision | Doc. confidence | Main reason |
|---|---|---|---|---|
| demo_01_alfa_energia_dividendo.pdf | DIVIDENDO | **AUTO_APPROVED** | 0.97 | All checks passed (2 minor note(s)) |
| demo_02_beta_siderurgia_proventos.pdf | JCP | **APPROVED_WITH_NOTES** | 0.97 | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.46); RULE_WARN:CL-002 |
| demo_03_gama_varejo_dividendo_datas.pdf | DIVIDENDO | **HUMAN_REVIEW** (HIGH) | 0.50 | payment_date ≥ ex_date: payment 2026-08-21 < ex 2026-08-25 |

## Exceptions

| Priority | Document | Field | Code | Issue | Suggested action |
|---|---|---|---|---|---|
| HIGH | demo_03_gama_varejo_dividendo_datas.pdf | payment_date | DT-004 | payment_date ≥ ex_date: payment 2026-08-21 < ex 2026-08-25 | Payment before ex date: likely typo — confirm with the issuer IR before booking |
| MEDIUM | demo_03_gama_varejo_dividendo_datas.pdf | ex_date | LOW_CONFIDENCE | Confidence 0.50 < 0.9: rule issue DT-004 | Verify the field against the document (evidence and confidence breakdown in the JSON) |
| INFO | demo_02_beta_siderurgia_proventos.pdf | — | RESOLVED | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.46) | None (see investigation annotations) |
| INFO | demo_02_beta_siderurgia_proventos.pdf | — | RESOLVED | Resolved by investigation: RULE_WARN:CL-002 | None (see investigation annotations) |
| INFO | demo_02_beta_siderurgia_proventos.pdf | — | RESOLVED | Resolved by investigation: CLASSIFICATION_CONFLICT (title DIVIDENDO vs body JCP) | None (see investigation annotations) |
