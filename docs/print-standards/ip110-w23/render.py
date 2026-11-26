"""Render and check the W23 offline paper standard."""

import argparse
import hashlib
import io
import json
from datetime import date
from pathlib import Path
from typing import NamedTuple

import pypdfium2
from PIL import Image, ImageChops, ImageDraw, ImageOps
from pypdf import PdfReader
from pypdf.generic import ContentStream
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

LAYOUT = json.loads(Path(__file__).with_name("layout.json").read_text(encoding="utf-8"))
FONT = "W23MicrosoftYaHei"
DPI = LAYOUT["print"]["dpi"]


class Field(NamedTuple):
    text: str
    x: float
    y: float
    align: str
    pt: float
    box: tuple
    width_percent: int = 100


def checked_text(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 120 or not value.isprintable():
        raise ValueError("A text field is empty, too long or contains control characters.")
    return value


def build_fields(sample):
    header = LAYOUT["header"]
    print_date = date.fromisoformat(sample["printDate"])
    calendar_fields = (f"{print_date.year:04d}", f"{print_date.month:02d}", f"{print_date.day:02d}")
    fields = [Field(**header["mark"]), Field(checked_text(sample["customerName"]), **header["customerName"])]
    settings = header["date"]
    fields.extend(Field(value, x, settings["y"], settings["align"], settings["pt"], box)
                  for value, x, box in zip(calendar_fields, settings["x"], settings["boxes"], strict=True))
    items = sample["items"]
    if len(items) != 3:
        raise ValueError("Exactly three item rows are required.")
    subtotals = []
    subtotal = LAYOUT["subtotal"]
    for row, item in enumerate(items):
        quantity, price = item["quantity"], item["priceCents"]
        if type(quantity) is not int or not 1 <= quantity <= 9999 or type(price) is not int or not 0 <= price <= 9_999_999:
            raise ValueError("Quantity must be positive and price must be nonnegative integer cents.")
        cents = quantity * price
        if cents > 9_999_999 or item.get("lineAmountCents", cents) != cents:
            raise ValueError("The line subtotal exceeds the paper cells or differs from input.")
        subtotals.append(cents)
        values = {"productName": checked_text(item["productName"]), "unit": checked_text(item["unit"]),
                  "quantity": str(quantity), "unitPrice": f"{price // 100}.{price % 100:02d}"}
        for key, value in values.items():
            settings = LAYOUT["rows"][key]
            left, right = settings["xBounds"]
            top, bottom = settings["yBounds"][row]
            fields.append(Field(value, settings["x"], settings["y"][row], settings["align"],
                                settings["pt"], (left, top, right, bottom)))
        digits = f"{cents:07d}"
        first_cell = min(len(digits) - len(digits.lstrip("0")), 4)
        last_cell = 5 if cents % 100 == 0 else 7
        top, bottom = subtotal["yBounds"][row]
        for cell in range(first_cell, last_cell):
            left, right = subtotal["xEdges"][cell:cell + 2]
            fields.append(Field(digits[cell], subtotal["x"][cell], subtotal["y"][row],
                                subtotal["align"], subtotal["pt"], (left, top, right, bottom)))
    total_cents = (sum(subtotals) + 5) // 10 * 10
    if not 10_000 <= total_cents <= 99_900 or total_cents % 100:
        raise ValueError("This paper standard requires a three-digit total with zero fractional yuan.")
    total = LAYOUT["total"]
    yuan_digits = str(total_cents // 100)
    for cell in total["cells"]:
        value = cell["text"] if "text" in cell else yuan_digits[cell["digit"]]
        fields.append(Field(value, cell["x"], total["y"], total["align"], total["pt"],
                            cell["box"], cell["widthPercent"]))
    return fields, total_cents


def pdf_bytes(fields, *, feed):
    buffer = io.BytesIO()
    width, height = LAYOUT["logicalPageMm"]
    size = LAYOUT["print"]["paperWidthAndFeedDepthMm"] if feed else (width, height)
    output = canvas.Canvas(buffer, pagesize=tuple(value * mm for value in size), invariant=1)
    output.setTitle("W23 iP110 offline paper trial")
    if feed:
        output.transform(0, 1, -1, 0, height * mm, 0)
    for field in fields:
        x, y = field.x * mm, (height - field.y) * mm
        if field.width_percent == 100:
            output.setFont(FONT, field.pt)
            draw = {"left": output.drawString, "center": output.drawCentredString, "right": output.drawRightString}
            draw[field.align](x, y, field.text)
            continue
        drawn_width = pdfmetrics.stringWidth(field.text, FONT, field.pt) * field.width_percent / 100
        output.saveState()
        text = output.beginText(x - drawn_width / 2, y)
        text.setFont(FONT, field.pt)
        text.setHorizScale(field.width_percent)
        text.textOut(field.text)
        output.drawText(text)
        output.restoreState()
    output.showPage()
    output.save()
    return buffer.getvalue()


def ink_mask(pdf):
    with pypdfium2.PdfDocument(pdf) as document:
        pixels = document[0].render(scale=DPI / 72).to_pil().convert("L")
    return ImageOps.invert(pixels).point(lambda level: 255 if level >= 128 else 0)


def pixel_box(box, margin=0):
    left, top, right, bottom = box
    return tuple(round(pos * DPI / 25.4)
                 for pos in (left + margin, top + margin, right - margin, bottom - margin))


def check_rasters(logical, feed, fields):
    ink = ink_mask(logical)
    allowed = Image.new("L", ink.size)
    drawing = ImageDraw.Draw(allowed)
    for index, field in enumerate(fields, 1):
        left, top, right, bottom = pixel_box(field.box, 0.10)
        if ink.crop((left, top, right, bottom)).getbbox() is None:
            raise ValueError(f"No visible ink in field {index}.")
        drawing.rectangle((left, top, right - 1, bottom - 1), fill=255)
    if ImageChops.subtract(ink, allowed).getbbox():
        raise ValueError("Some ink crosses a field's estimated safe area.")
    if any(ink.crop(pixel_box(box)).getbbox() for box in LAYOUT["total"]["blankBoxes"]):
        raise ValueError("A reserved blank region has visible ink.")
    feed_ink = ink_mask(feed)
    profile = LAYOUT["print"]
    if list(feed_ink.size) != profile["expectedRasterPx"]:
        raise ValueError("Unexpected feed raster dimensions.")
    left, top, right, bottom = (value * 25.4 / DPI for value in feed_ink.getbbox())
    ml, mt, mr, mb = profile["unprintableLTRBmm"]
    width, height = profile["paperWidthAndFeedDepthMm"]
    if not (ml < left < right < width - mr and mt < top < bottom < height - mb):
        raise ValueError("The raster exceeds the driver drawing area.")


def render_sample(sample, font_path):
    face = TTFont(FONT, str(font_path), subfontIndex=LAYOUT["font"]["index"])
    pdfmetrics.registerFont(face)
    fields, total_cents = build_fields(sample)
    if any(not face.face.charToGlyph.get(ord(char)) for field in fields for char in field.text):
        raise ValueError("The selected font is missing a glyph.")
    feed = pdf_bytes(fields, feed=True)
    reader = PdfReader(io.BytesIO(feed))
    page, = reader.pages
    width, height = LAYOUT["print"]["paperWidthAndFeedDepthMm"]
    if page.rotation != 0 or abs(float(page.mediabox.width) / mm - width) > 0.001 or abs(float(page.mediabox.height) / mm - height) > 0.001:
        raise ValueError("Unexpected PDF page size or rotation.")
    transforms = [[float(value) for value in operands]
                  for operands, op in ContentStream(page.get_contents(), reader).operations if op == b"cm"]
    if len(transforms) != 2 or transforms[0] != [1, 0, 0, 1, 0, 0] or transforms[1][:4] != [0, 1, -1, 0] or abs(transforms[1][4] / mm - width) > 0.001 or transforms[1][5] != 0:
        raise ValueError("Unexpected PDF content transform.")
    expected_text = "".join("".join(field.text.split()) for field in fields)
    if "".join(page.extract_text().split()) != expected_text:
        raise ValueError("Extracted PDF content differs from the rendered fields.")
    check_rasters(pdf_bytes(fields, feed=False), feed, fields)
    return feed, {"pages": 1, "fields": len(fields), "totalCents": total_cents,
                  "sha256": hashlib.sha256(feed).hexdigest()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--font", type=Path, required=True)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    sample = json.loads(args.input.read_text(encoding="utf-8"))
    pdf, summary = render_sample(sample, args.font)
    with args.output.open("xb") as stream:
        stream.write(pdf)
    print(json.dumps({key: value for key, value in summary.items() if key != "totalCents"}))


if __name__ == "__main__":
    main()
