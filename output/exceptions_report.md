# Exceptions report — run `92307f01e56b`

Generated 2026-11-04T16:28:41+00:00 · golden records `golden records.csv` (12 rows, sha256 6ce677a6849f…)

| Decision | Documents |
|---|---|
| AUTO_APPROVED | 1 |
| APPROVED_WITH_NOTES | 4 |
| HUMAN_REVIEW | 3 |
| REJECTED | 0 |

## Documents

| Document | Type | Decision | Doc. confidence | Main reason |
|---|---|---|---|---|
| 01_energetica_vale_tiete_dividendo.pdf | DIVIDENDO | **AUTO_APPROVED** | 0.94 | All checks passed (2 minor note(s)) |
| 02_banco_meridional_jcp.pdf | JCP | **APPROVED_WITH_NOTES** | 0.97 | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.47) |
| 03_siderurgica_paranaense_proventos.pdf | JCP | **APPROVED_WITH_NOTES** | 0.95 | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.36); RULE_WARN:CL-002 |
| 04_rede_varejo_jcp_sem_data.pdf | JCP | **HUMAN_REVIEW** (MEDIUM) | 0.00 | payment_date present for cash events: Payment date explicitly pending in the notice: 'Data de pagamento A definir (vide aviso complementar)' |
| 05_aurora_saneamento_dividendo_datas.pdf | DIVIDENDO | **HUMAN_REVIEW** (HIGH) | 0.50 | payment_date ≥ ex_date: payment 2026-07-10 < ex 2026-07-16 |
| 06_petroquimica_litoral_grupamento.pdf | GRUPAMENTO | **APPROVED_WITH_NOTES** | 0.95 | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.51) |
| 07_telecom_norte_jcp_SCAN.pdf | JCP | **APPROVED_WITH_NOTES** | 0.94 | Resolved by investigation: LOW_CONFIDENCE:record_date (0.88); LOW_CONFIDENCE:currency (0.89) |
| 08_construtora_horizonte_bonificacao.pdf | BONIFICACAO | **HUMAN_REVIEW** (HIGH) | 1.00 | Issuer found in golden records: No golden record for ISIN=BRCNHZACNOR5, ticker=CNHZ3, CNPJ=09.888.999/0001-21, name='CONSTRUTORA HORIZONTE S.A.'; closest: Banco Meridional do Brasil S.A. (0.43) |

## Exceptions

| Priority | Document | Field | Code | Issue | Suggested action |
|---|---|---|---|---|---|
| HIGH | 05_aurora_saneamento_dividendo_datas.pdf | payment_date | DT-004 | payment_date ≥ ex_date: payment 2026-07-10 < ex 2026-07-16 | Payment before ex date: likely typo — confirm with the issuer IR before booking |
| HIGH | 08_construtora_horizonte_bonificacao.pdf | issuer_name | GR-001 | Issuer found in golden records: No golden record for ISIN=BRCNHZACNOR5, ticker=CNHZ3, CNPJ=09.888.999/0001-21, name='CONSTRUTORA HORIZONTE S.A.'; closest: Banco Meridional do Brasil S.A. (0.43) | Register the issuer in the golden records (or reject the notice) and re-run |
| MEDIUM | 04_rede_varejo_jcp_sem_data.pdf | payment_date | DT-005 | payment_date present for cash events: Payment date explicitly pending in the notice: 'Data de pagamento A definir (vide aviso complementar)' | Await the complementary notice with the payment date; keep the event pending |
| MEDIUM | 05_aurora_saneamento_dividendo_datas.pdf | ex_date | LOW_CONFIDENCE | Confidence 0.50 < 0.9: rule issue DT-004 | Verify the field against the document (evidence and confidence breakdown in the JSON) |
| INFO | 02_banco_meridional_jcp.pdf | — | RESOLVED | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.47) | None (see investigation annotations) |
| INFO | 03_siderurgica_paranaense_proventos.pdf | — | RESOLVED | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.36) | None (see investigation annotations) |
| INFO | 03_siderurgica_paranaense_proventos.pdf | — | RESOLVED | Resolved by investigation: RULE_WARN:CL-002 | None (see investigation annotations) |
| INFO | 03_siderurgica_paranaense_proventos.pdf | — | RESOLVED | Resolved by investigation: CLASSIFICATION_CONFLICT (title DIVIDENDO vs body JCP) | None (see investigation annotations) |
| INFO | 06_petroquimica_litoral_grupamento.pdf | — | RESOLVED | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.51) | None (see investigation annotations) |
| INFO | 07_telecom_norte_jcp_SCAN.pdf | — | RESOLVED | Resolved by investigation: LOW_CONFIDENCE:record_date (0.88) | None (see investigation annotations) |
| INFO | 07_telecom_norte_jcp_SCAN.pdf | — | RESOLVED | Resolved by investigation: LOW_CONFIDENCE:currency (0.89) | None (see investigation annotations) |
| INFO | 07_telecom_norte_jcp_SCAN.pdf | — | RESOLVED | Resolved by investigation: CLASSIFICATION_LOW_CONFIDENCE (0.57) | None (see investigation annotations) |
| INFO | 07_telecom_norte_jcp_SCAN.pdf | — | RESOLVED | Resolved by investigation: OCR_DOCUMENT | None (see investigation annotations) |
