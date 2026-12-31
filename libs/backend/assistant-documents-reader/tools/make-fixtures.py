"""Generate synthetic PDF and JPEG fixtures with Pillow, pypdf and ReportLab."""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont
from pypdf import PdfReader, PdfWriter
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

FIXTURES = Path(__file__).resolve().parents[1] / "tests" / "fixtures"


def receipts():
    receipt = Image.new("RGB", (1440, 2400), (245, 242, 230))
    draw = ImageDraw.Draw(receipt)
    draw.rectangle((80, 80, 1360, 185), fill=(155, 33, 38))
    draw.rectangle((80, 2200, 1360, 2320), fill=(34, 68, 121))
    font = ImageFont.load_default(size=75)
    for row, label in enumerate(
        ["SYNTHETIC RECEIPT", "2026-01-18", "Tortillas     19.50", "Frijoles      83.22", "TOTAL MXN    102.72"]
    ):
        draw.text((125, 280 + row * 200), label, font=font, fill=(35, 31, 27))
    receipt.save(FIXTURES / "receipt-clear.jpg", quality=87, optimize=True)
    receipt.filter(ImageFilter.GaussianBlur(12)).save(FIXTURES / "receipt-blurry.jpg", quality=87, optimize=True)

    exif = Image.Exif()
    exif[274] = 6
    receipt.transpose(Image.Transpose.ROTATE_90).save(FIXTURES / "receipt-rotated.jpg", exif=exif, optimize=True)

    exif = Image.Exif()
    exif[270] = "Synthetic GPS metadata"
    exif[34853] = {1: "N", 2: (0.0, 0.0, 0.0), 3: "E", 4: (0.0, 0.0, 0.0)}
    receipt.save(FIXTURES / "receipt-gps.jpg", exif=exif, optimize=True)


def statement_page(pdf):
    pdf.setFont("Helvetica", 11)
    pdf.drawString(45, 540, "Synthetic statement - MXN")
    pdf.drawString(45, 512, "Opening")
    pdf.drawString(210, 512, "1000.00")
    for y, date, description, amount in (
        (480, "2026-01-18", "Mercado", "-102.72"),
        (460, "2026-01-19", "Deposito", "90071992547409.93"),
    ):
        # Write the columns out of reading order to exercise geometry.
        pdf.drawString(210, y, amount)
        pdf.drawString(45, y, date)
        pdf.drawString(130, y, description)
    pdf.drawString(45, 420, "Closing")
    pdf.drawString(210, 420, "90071992548307.21")
    pdf.showPage()


def pdfs():
    size = (400, 600)
    text_pdf = canvas.Canvas(str(FIXTURES / "text.pdf"), pagesize=size, invariant=1)
    statement_page(text_pdf)
    text_pdf.save()

    scan_path = FIXTURES / "scanned.pdf"
    scanned_pdf = canvas.Canvas(str(scan_path), pagesize=size, invariant=1)
    image = ImageReader(str(FIXTURES / "receipt-clear.jpg"))
    scanned_pdf.drawImage(image, 35, 50, 330, 500)
    scanned_pdf.showPage()
    scanned_pdf.save()

    mixed = PdfWriter()
    mixed.append(FIXTURES / "text.pdf")
    scan_page = PdfReader(scan_path).pages[0]
    for _ in range(16):
        mixed.add_page(scan_page)
    mixed.append(FIXTURES / "text.pdf")
    mixed.write(FIXTURES / "mixed.pdf")

    locked = PdfWriter(clone_from=FIXTURES / "text.pdf")
    locked.encrypt("synthetic-reader-fixture", algorithm="RC4-128")
    locked.write(FIXTURES / "password.pdf")

    long_pdf = canvas.Canvas(str(FIXTURES / "too-long.pdf"), pagesize=size, invariant=1, pageCompression=0)
    for _ in range(151):
        long_pdf.showPage()
    long_pdf.save()
    (FIXTURES / "damaged.pdf").write_bytes(b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog\n")


if __name__ == "__main__":
    FIXTURES.mkdir(exist_ok=True)
    receipts()
    pdfs()
