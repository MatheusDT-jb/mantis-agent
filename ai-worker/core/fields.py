"""Field catalog: which fields exist, which apply to which event type, and which are required."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class FieldSpec:
    name: str
    kind: str  # text | cnpj | isin | ticker | class | body | date | amount | rate | currency | ratio | period
    description: str


FIELDS: dict[str, FieldSpec] = {
    f.name: f
    for f in [
        FieldSpec("issuer_name", "text", "Issuer legal name (emissor)"),
        FieldSpec("issuer_cnpj", "cnpj", "Issuer CNPJ"),
        FieldSpec("isin", "isin", "ISIN code of the affected share"),
        FieldSpec("ticker", "ticker", "B3 trading code (código de negociação)"),
        FieldSpec("share_class", "class", "Share class: ON, PN, PNA, PNB, UNIT"),
        FieldSpec("approval_body", "body", "Approving body: RCA, AGO, AGE, AGOE, DIRETORIA"),
        FieldSpec("approval_date", "date", "Approval date (data de aprovação / reunião / assembleia)"),
        FieldSpec("record_date", "date", "Record date (data-base / data com)"),
        FieldSpec("ex_date", "date", "Ex date (data ex)"),
        FieldSpec("payment_date", "date", "Payment / credit date (data de pagamento)"),
        FieldSpec("gross_amount_per_share", "amount", "Gross amount per share (valor bruto por ação)"),
        FieldSpec("net_amount_per_share", "amount", "Net amount per share (valor líquido por ação)"),
        FieldSpec("withholding_tax_rate", "rate", "Income tax withholding rate (IRRF %)"),
        FieldSpec("currency", "currency", "Currency of the amounts (ISO 4217)"),
        FieldSpec("ratio", "ratio", "Proportion of the stock event"),
        FieldSpec("cost_basis_per_share", "amount", "Tax cost basis per bonus share (custo atribuído)"),
        FieldSpec("credit_date", "date", "Date bonus shares are credited"),
        FieldSpec("first_trading_date_adjusted", "date", "First trading day with adjusted (grouped/split) shares"),
        FieldSpec("fraction_adjustment_period", "period", "Window for shareholders to adjust fractions"),
        FieldSpec("notice_date", "date", "Date the notice was signed"),
    ]
}

COMMON = ["issuer_name", "issuer_cnpj", "isin", "ticker", "share_class", "approval_body", "approval_date",
          "record_date", "ex_date", "notice_date"]
CASH_FIELDS = ["gross_amount_per_share", "net_amount_per_share", "withholding_tax_rate", "currency", "payment_date"]

APPLICABLE: dict[str, list[str]] = {
    "DIVIDENDO": COMMON + CASH_FIELDS,
    "JCP": COMMON + CASH_FIELDS,
    "RENDIMENTO": COMMON + CASH_FIELDS,
    "AMORTIZACAO": COMMON + CASH_FIELDS,
    "RESTITUICAO_CAPITAL": COMMON + CASH_FIELDS,
    "BONIFICACAO": COMMON + ["ratio", "cost_basis_per_share", "credit_date", "currency"],
    "GRUPAMENTO": COMMON + ["ratio", "first_trading_date_adjusted", "fraction_adjustment_period"],
    "DESDOBRAMENTO": COMMON + ["ratio", "first_trading_date_adjusted", "fraction_adjustment_period"],
    "SUBSCRICAO": COMMON + ["ratio", "gross_amount_per_share", "currency", "payment_date"],
    "OUTRO": list(FIELDS),
    "NAO_EVENTO": [],
}

_ID = ["issuer_name", "isin", "ticker"]
REQUIRED: dict[str, list[str]] = {
    "DIVIDENDO": _ID + ["record_date", "ex_date", "gross_amount_per_share", "currency", "payment_date"],
    "JCP": _ID + ["record_date", "ex_date", "gross_amount_per_share", "withholding_tax_rate", "currency", "payment_date"],
    "RENDIMENTO": _ID + ["record_date", "gross_amount_per_share", "currency", "payment_date"],
    "AMORTIZACAO": _ID + ["record_date", "gross_amount_per_share", "currency", "payment_date"],
    "RESTITUICAO_CAPITAL": _ID + ["record_date", "gross_amount_per_share", "currency", "payment_date"],
    "BONIFICACAO": _ID + ["record_date", "ex_date", "ratio", "cost_basis_per_share"],
    "GRUPAMENTO": _ID + ["record_date", "ratio"],
    "DESDOBRAMENTO": _ID + ["record_date", "ratio"],
    "SUBSCRICAO": _ID + ["record_date", "ratio", "gross_amount_per_share", "payment_date"],
    "OUTRO": _ID,
    "NAO_EVENTO": [],
}

CASH_EVENTS = {"DIVIDENDO", "JCP", "RENDIMENTO", "AMORTIZACAO", "RESTITUICAO_CAPITAL"}
STOCK_EVENTS = {"BONIFICACAO", "GRUPAMENTO", "DESDOBRAMENTO"}

TAX_NOTES = {
    "DIVIDENDO": "Since 2026 (Lei 15.270/2025) dividends are subject to 10% IRRF only on the portion above "
                 "R$ 50,000/month per beneficiary from the same payer: net per share is holder-dependent.",
    "JCP": "JCP (Lei 9.249/95, art. 9º) — IRRF 17.5% on gross (2026+); deductible for the issuer; "
           "net per share = gross × (1 − 17.5%).",
    "BONIFICACAO": "Stock bonus — no cash; the stated cost basis (custo atribuído) sets the tax cost of new shares.",
    "GRUPAMENTO": "Reverse split — positions divided by the ratio; no cash or tax event (fractions auctioned).",
    "DESDOBRAMENTO": "Split — positions multiplied by the ratio; no cash or tax event.",
}
