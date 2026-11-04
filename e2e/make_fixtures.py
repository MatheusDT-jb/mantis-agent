"""Generates the e2e fixtures (one per supported format + invalid inputs). Run with the AI worker's venv:
    ai-worker/.venv/Scripts/python e2e/make_fixtures.py
"""

import shutil
import zipfile
from email.message import EmailMessage
from pathlib import Path

from docx import Document
from openpyxl import Workbook
from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).parent / "fixtures"
REPO = Path(__file__).resolve().parents[1]
OUT.mkdir(exist_ok=True)

NOTICE = ("AVISO AOS ACIONISTAS - Telecom Norte Participações S.A. (TLNR4). Juros sobre capital próprio de "
          "R$ 0,1124300000 por ação, IRRF 17,5%. Data com 22/06/2026, ex 23/06/2026, pagamento 21/08/2026.")

d = Document()
d.add_heading("Aviso aos Acionistas", 1)
d.add_paragraph(NOTICE)
d.save(OUT / "aviso_jcp.docx")

wb = Workbook()
ws = wb.active
ws.title = "Eventos"
ws.append(["ticker", "evento", "valor_bruto", "data_com", "pagamento"])
ws.append(["TLNR4", "JCP", "0,11243", "22/06/2026", "21/08/2026"])
ws.append(["TIET3", "DIVIDENDO", "0,4275", "12/06/2026", "03/07/2026"])
wb.save(OUT / "eventos.xlsx")

(OUT / "eventos.csv").write_text("ticker;evento;valor_bruto;data_com\nTLNR4;JCP;0,11243;22/06/2026\nTIET3;DIVIDENDO;0,4275;12/06/2026\n",
                                 encoding="utf-8")
(OUT / "notas.md").write_text("# Notas do evento\n\n- **Emissor:** Telecom Norte\n- **Tipo:** JCP\n\n| Campo | Valor |\n|---|---|\n"
                              "| Data com | 22/06/2026 |\n| Pagamento | 21/08/2026 |\n", encoding="utf-8")
(OUT / "aviso.html").write_text("<html><body><h1>Aviso aos Acionistas</h1><p>" + NOTICE + "</p>"
                                "<script>document.body.innerHTML='SCRIPT EXECUTED'</script></body></html>", encoding="utf-8")
(OUT / "evento.json").write_text('{"ticker":"TLNR4","evento":"JCP","valor_bruto":"0,11243","pagamento":"21/08/2026"}', encoding="utf-8")

msg = EmailMessage()
msg["Subject"] = "Aviso aos Acionistas - JCP"
msg["From"] = "ri@telecomnorte.example"
msg["To"] = "asset.servicing@example.com"
msg.set_content(NOTICE)
(OUT / "aviso.eml").write_bytes(bytes(msg))

img = Image.new("RGB", (1240, 620), "white")
draw = ImageDraw.Draw(img)
try:
    font = ImageFont.truetype("arial.ttf", 30)
except OSError:
    font = ImageFont.load_default()
y = 40
for line in ["AVISO AOS ACIONISTAS", "Telecom Norte Participações S.A. - TLNR4", "Juros sobre capital próprio",
             "Valor bruto por ação: R$ 0,1124300000", "Data com: 22/06/2026", "Pagamento: 21/08/2026"]:
    draw.text((60, y), line, fill="black", font=font)
    y += 80
img.save(OUT / "aviso_scan.png")

with zipfile.ZipFile(OUT / "pacote.zip", "w") as z:
    z.write(OUT / "aviso_jcp.docx", "aviso_jcp.docx")
    z.write(OUT / "eventos.csv", "eventos.csv")

# invalid inputs
(OUT / "golden_invalid.csv").write_text("nome;codigo\nFoo;BAR3\n", encoding="utf-8")
(OUT / "malware.exe").write_bytes(b"MZ\x90\x00" + b"\x00" * 64)
shutil.copy(REPO / "golden_records" / "golden records.csv", OUT / "golden_records.csv")
print("fixtures:", sorted(p.name for p in OUT.iterdir()))
