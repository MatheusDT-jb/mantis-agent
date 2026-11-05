"""Generates the 3 fictional notices + golden records used by the welcome tour's demo run.

Run (ReportLab is not a project dependency):
    uv run --no-project --with reportlab python tests/demo/make_demo_documents.py
Outputs to backend/Cae.Backend/Demo/documents/ and backend/Cae.Backend/Demo/golden_records.csv.

Each notice is designed for one outcome in the hybrid pipeline:
  demo_01 Alfa Energia      clean dividend notice                      → AUTO_APPROVED
  demo_02 Beta Siderurgia   title says "Dividendos", body is JCP       → Copilot confirms JCP → APPROVED_WITH_NOTES
  demo_03 Gama Varejo       payment date before the ex-date (DT-004)   → HUMAN_REVIEW (fixed in the tour)
"""

from __future__ import annotations

from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfgen import canvas

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / "backend" / "Cae.Backend" / "Demo"

DOCS = [
    {
        "file": "demo_01_alfa_energia_dividendo.pdf",
        "issuer": "ALFA ENERGIA RENOVÁVEL S.A.",
        "cnpj": "11.222.333/0001-81", "nire": "35.300.000.101",
        "title": "AVISO AOS ACIONISTAS — Pagamento de Dividendos",
        "body": [
            "A Alfa Energia Renovável S.A. (“Companhia”) comunica aos seus acionistas e ao mercado em geral que o "
            "Conselho de Administração, em reunião realizada em 03 de agosto de 2026, aprovou a distribuição de "
            "dividendos à conta do lucro líquido do exercício social encerrado em 31 de dezembro de 2025.",
            "Farão jus aos dividendos os acionistas inscritos nos registros da Companhia ao final do dia 17 de agosto "
            "de 2026 (data-base / “data com”), passando as ações a ser negociadas “ex-dividendos” a partir de 18 de "
            "agosto de 2026.",
            "Os dividendos estão sujeitos à retenção de Imposto de Renda na Fonte (IRRF) à alíquota de 10% apenas sobre "
            "a parcela que exceder R$ 50.000,00 mensais por beneficiário, nos termos da legislação vigente.",
        ],
        "table": [
            ("Tipo de evento", "Dividendo"),
            ("Valor bruto por ação ordinária (ON)", "R$ 0,3850000000"),
            ("Data de aprovação (RCA)", "03/08/2026"),
            ("Data-base (“data com”)", "17/08/2026"),
            ("Data “ex-dividendos”", "18/08/2026"),
            ("Data de pagamento", "04/09/2026"),
            ("Código de negociação", "ALFA3 (ISIN BRALFAACNOR2)"),
        ],
        "place": "São Paulo (SP), 03 de agosto de 2026.",
        "signer": ("Juliana Prado Martins", "Diretora de Relações com Investidores"),
    },
    {
        "file": "demo_02_beta_siderurgia_proventos.pdf",
        "issuer": "BETA SIDERURGIA DO SUL S.A.",
        "cnpj": "22.333.444/0001-50", "nire": "43.300.000.102",
        "title": "AVISO AOS ACIONISTAS — Distribuição de Dividendos",
        "body": [
            "A Beta Siderurgia do Sul S.A. comunica aos seus acionistas a deliberação do Conselho de Administração, em "
            "reunião de 05 de agosto de 2026, que aprovou o crédito de proventos a título de juros sobre o capital "
            "próprio, calculados sobre as contas do patrimônio líquido e limitados à variação pro rata die da Taxa de "
            "Juros de Longo Prazo, nos termos do art. 9º da Lei nº 9.249/95.",
            "O valor será objeto de retenção de Imposto de Renda na Fonte à alíquota de 17,5%, sendo informado abaixo o "
            "valor líquido por ação, e será imputado ao dividendo mínimo obrigatório do exercício.",
            "Terão direito os acionistas detentores de ações ao final do pregão de 19 de agosto de 2026, negociando-se "
            "as ações “ex” a partir de 20 de agosto de 2026.",
        ],
        "table": [
            ("Natureza do provento (conforme corpo do aviso)", "Juros sobre o capital próprio"),
            ("Valor bruto por ação ON", "R$ 0,1200000000"),
            ("Imposto de Renda Retido na Fonte", "17,5%"),
            ("Valor líquido por ação ON", "R$ 0,0990000000"),
            ("Data-base (“data com”)", "19/08/2026"),
            ("Data “ex”", "20/08/2026"),
            ("Data de pagamento", "15/09/2026"),
            ("Código de negociação", "BSUL3 (ISIN BRBSULACNOR6)"),
        ],
        "place": "Porto Alegre (RS), 05 de agosto de 2026.",
        "signer": ("Ricardo Menezes Lopes", "Diretor de Relações com Investidores"),
    },
    {
        "file": "demo_03_gama_varejo_dividendo_datas.pdf",
        "issuer": "GAMA VAREJO NACIONAL S.A.",
        "cnpj": "33.444.555/0001-19", "nire": "35.300.000.103",
        "title": "AVISO AOS ACIONISTAS — Pagamento de Dividendos Intercalares",
        "body": [
            "A Gama Varejo Nacional S.A. comunica que o Conselho de Administração, em reunião de 10 de agosto de 2026, "
            "aprovou a distribuição de dividendos intercalares à conta de reservas de lucros, conforme abaixo.",
            "Terão direito ao provento os acionistas inscritos nos registros da Companhia ao final do dia 24 de agosto "
            "de 2026 (“data com”). As ações serão negociadas “ex-dividendos” a partir de 25 de agosto de 2026.",
            "O crédito aos acionistas ocorrerá na data de pagamento indicada abaixo, por meio da instituição "
            "depositária das ações.",
        ],
        "table": [
            ("Tipo de evento", "Dividendo intercalar"),
            ("Valor bruto por ação ON", "R$ 0,2500000000"),
            ("Data de aprovação (RCA)", "10/08/2026"),
            ("Data-base (“data com”)", "24/08/2026"),
            ("Data “ex-dividendos”", "25/08/2026"),
            ("Data de pagamento", "21/08/2026"),
            ("Código de negociação", "GAMA3 (ISIN BRGAMAACNOR0)"),
        ],
        "place": "São Paulo (SP), 10 de agosto de 2026.",
        "signer": ("Fernanda Rocha Almeida", "Diretora de Relações com Investidores"),
    },
]

GOLDEN = """emissor,cnpj,isin,ticker,classe,segmento_listagem,status
Alfa Energia Renovável S.A.,11.222.333/0001-81,BRALFAACNOR2,ALFA3,ON,Novo Mercado,ativo
Beta Siderurgia do Sul S.A.,22.333.444/0001-50,BRBSULACNOR6,BSUL3,ON,Nível 1,ativo
Gama Varejo Nacional S.A.,33.444.555/0001-19,BRGAMAACNOR0,GAMA3,ON,Novo Mercado,ativo
Delta Logística S.A.,44.555.666/0001-03,BRDLTAACNOR4,DLTA3,ON,Novo Mercado,ativo
Épsilon Saneamento S.A.,55.666.777/0001-71,BREPSNACNOR8,EPSN3,ON,Nível 2,ativo
"""


def _wrap(c: canvas.Canvas, text: str, width: float, font: str, size: float) -> list[str]:
    words, lines, cur = text.split(), [], ""
    for w in words:
        trial = f"{cur} {w}".strip()
        if c.stringWidth(trial, font, size) <= width:
            cur = trial
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def render(doc: dict, path: Path) -> None:
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setTitle(doc["title"])
    w, h = A4
    left, right = 20 * mm, w - 20 * mm
    y = h - 25 * mm
    c.setFont("Helvetica-Bold", 14)
    c.drawCentredString(w / 2, y, doc["issuer"])
    y -= 6 * mm
    c.setFont("Helvetica", 8.5)
    c.drawCentredString(w / 2, y, f"Companhia Aberta | CNPJ/ME nº {doc['cnpj']} | NIRE {doc['nire']}")
    y -= 4 * mm
    c.line(left, y, right, y)
    y -= 12 * mm
    c.setFont("Helvetica-Bold", 11)
    c.drawCentredString(w / 2, y, doc["title"])
    y -= 9 * mm
    c.setFont("Helvetica", 9.5)
    for para in doc["body"]:
        for line in _wrap(c, para, right - left, "Helvetica", 9.5):
            c.drawString(left, y, line)
            y -= 4.6 * mm
        y -= 2.5 * mm
    y -= 3 * mm
    for k, v in doc["table"]:
        c.setFont("Helvetica-Bold", 9)
        c.drawString(left + 2 * mm, y, k)
        c.setFont("Helvetica", 9)
        c.drawString(left + 95 * mm, y, v)
        y -= 2.2 * mm
        c.setLineWidth(0.3)
        c.line(left, y, right, y)
        y -= 4.6 * mm
    y -= 8 * mm
    c.setFont("Helvetica", 9.5)
    c.drawString(left + 2 * mm, y, doc["place"])
    y -= 22 * mm
    c.line(w / 2 - 35 * mm, y, w / 2 + 35 * mm, y)
    y -= 5 * mm
    c.setFont("Helvetica-Bold", 9)
    c.drawCentredString(w / 2, y, doc["signer"][0])
    y -= 4.5 * mm
    c.setFont("Helvetica", 9)
    c.drawCentredString(w / 2, y, doc["signer"][1])
    c.showPage()
    c.save()


def main() -> None:
    (OUT / "documents").mkdir(parents=True, exist_ok=True)
    for d in DOCS:
        render(d, OUT / "documents" / d["file"])
        print("wrote", d["file"])
    (OUT / "golden_records.csv").write_text(GOLDEN, encoding="utf-8")
    print("wrote golden_records.csv")


if __name__ == "__main__":
    main()
