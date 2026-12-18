"""Offline W49 sale overlay. UTF-8 frozen SALE (or {"snapshot": SALE}) in, PDF out.

Pillow rasterizes the local Chinese face, including Linux Noto CFF. No driver,
network, database or workstation calibration files are needed at runtime.
"""
import io
import json
import os
import sys
import zlib
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from zoneinfo import ZoneInfo

from PIL import Image, ImageFont


# Millimetres, origin at top left of the upright stationery. Anchors are
# baselines from W23/W26. The grid centres come from the measured W23 rows,
# not an extrapolation of row 1. W28 leaves two empty rows before the total.
DPI = 600
FEED_SIZE = (4489, 3071)
CENTRES = (47.6158, 55.11275, 62.6097, 70.1356, 77.63255, 85.1295,
           92.62645, 100.1234, 107.62035, 115.1173, 122.6432, 130.14015, 137.6371)
MONEY_X = (89.9, 94.55, 99.2, 103.8, 108.45, 113.1, 117.8)
MONEY_BANDS = ((88, 91.54), (92.6, 96.44), (97.3, 101.35), (101.9, 106.25),
               (106.61, 111.15), (111.51, 115.8), (116.41, 120.6))


def px(mm):
    return round(mm * DPI / 25.4)


def integer(value, low=0, high=9_999_999):
    if type(value) is not int or not low <= value <= high:
        raise ValueError("invalid frozen integer or cell overflow")
    return value


def label(value):
    if not isinstance(value, str) or not value.strip() or not value.isprintable() or len(value) > 256:
        raise ValueError("invalid frozen label")
    return value


def validate(sale):
    if not isinstance(sale, dict) or sale.get("type") != "SALE":
        raise ValueError("expected a frozen sale")
    label(sale["customerName"])
    stamp = datetime.fromisoformat(sale["createdAt"].replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("order timestamp requires timezone")
    rows = sale["items"]
    if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
        raise ValueError("expected 1 to 100 sale lines")
    goods = 0
    ids = set()
    for row in rows:
        label(row["productName"])
        label(row["unit"])
        if "lineId" in row:
            key = label(row["lineId"])
            if key in ids:
                raise ValueError("duplicate frozen line")
            ids.add(key)
        amount = integer(row["lineAmountCents"])
        if integer(row["priceCents"]) * integer(row["quantity"], 1) != amount:
            raise ValueError("inconsistent line amount")
        goods += amount
    totals = sale["totals"]
    if integer(totals["goodsCents"], 0, 999_999_900) != goods:
        raise ValueError("inconsistent goods total")
    raw = goods - integer(totals["creditCents"], 0, goods) - integer(totals["waiverCents"], 0, goods)
    due = integer(totals["receivableCents"])
    # Reconcile the signed frozen delta. Never apply today's price or rounding
    # rules to a historical sale, including W46R's 840-cent electronic order.
    if raw < 0 or raw + integer(totals["roundingCents"], -99, 5) != due:
        raise ValueError("inconsistent frozen receivable")
    return stamp.astimezone(ZoneInfo("Asia/Shanghai")).date()


def paginate(rows):
    pages = [rows[i:i + 10] for i in range(0, len(rows), 10)]
    if len(pages) > 1 and len(pages[-1]) < 4:
        n = 4 - len(pages[-1])
        pages[-1] = pages[-2][-n:] + pages[-1]
        pages[-2] = pages[-2][:-n]
    return pages


def local_font():
    if os.name == "nt":
        return Path("C:/Windows/Fonts/msyh.ttc"), 0
    return Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"), 2


@lru_cache(maxsize=16)
def face(size):
    path, index = local_font()
    if not path.is_file():
        raise ValueError("Chinese overlay font unavailable")
    return ImageFont.truetype(str(path), size, index=index)


@lru_cache(maxsize=1024)
def check_glyph(char):
    if char == " ":
        return
    font = face(80)
    ink = font.getmask(char)
    if not ink.getbbox() or bytes(ink) == bytes(font.getmask("\u0378")):
        raise ValueError("unsupported glyph in overlay")


class Sheet:
    def __init__(self):
        self.ink = Image.new("1", FEED_SIZE[::-1])

    def put(self, text, x, y, pt, band, vertical, align="m", width=1):
        """Fit the ink inside the measured cell, never crop or truncate a label."""
        for char in text:
            check_glyph(char)
        left, right = map(px, band)
        top, bottom = map(px, vertical)
        for size in range(round(pt * DPI / 72), round(7 * DPI / 72) - 1, -2):
            glyphs, (dx, dy) = face(size).getmask2(text, mode="L", anchor=align + "s")
            mask = Image.frombytes("L", glyphs.size, bytes(glyphs))
            if width != 1:
                mask = mask.resize((round(mask.width * width), mask.height))
            mask = mask.point(lambda v: 255 if v >= 128 else 0, mode="1")
            bounds = mask.getbbox()
            if not bounds:
                raise ValueError("empty overlay field")
            ax, ay = px(x) + round(dx * width), px(y) + dy
            x0, y0, x1, y1 = bounds
            if left <= ax + x0 and ax + x1 <= right and top <= ay + y0 and ay + y1 <= bottom:
                self.ink.paste(255, (ax, ay, ax + mask.width, ay + mask.height), mask)
                return
        raise ValueError("overlay field does not fit its cell")

    def amount(self, cents, y, vertical, total=False):
        digits = f"{cents:07d}"
        first = min(4, len(digits) - len(digits.lstrip("0")))
        pt = 11.5 if total else 9.5
        if total:
            if first >= 2:
                self.put("合", 89.74, y, pt, MONEY_BANDS[0], vertical, width=.85)
                self.put("计", 94.61, y, pt, MONEY_BANDS[1], vertical, width=.85)
                self.put("；", 98.85, y, pt, (97.3, 98.3), vertical)
            else:
                # Four/five yuan digits need the full grid. The unit-price
                # cell on the total line is otherwise empty.
                self.put("合计", 80.9, y, pt, (73.8, 86.64), vertical)
        for i in range(first, 7):
            if i >= 5 and digits[i] == "0":
                continue
            x, band = MONEY_X[i], MONEY_BANDS[i]
            if total and i == 2 and first == 2:
                band = (98.3, band[1])
                if digits[i] != "1":
                    x += .35
            if total and i == 4 and cents % 100:
                band = (band[0], 109.85)
            self.put(digits[i], x, y, pt, band, vertical)
        if total and cents % 100:
            self.put(".", 110.4, y, pt, (109.95, 111.05), vertical)

    def draw(self, sale, day, rows, page, count):
        self.put(f"测试 第{page}页/共{count}页", 52, 7.5, 8, (51, 85), (5, 10), "l")
        self.put(sale["customerName"], 20, 34.7, 11, (16, 86), (29.5, 35.6), "l")
        for part, x, band in zip(day.isoformat().split("-"), (100.5, 109, 117.3),
                                 ((91, 101.4), (104, 109.9), (112.2, 118.2))):
            self.put(part, x, 34.7, 9.5, band, (30, 35.6), "r")
        for i, row in enumerate(rows):
            c = CENTRES[i]
            vertical = (c - 3.24, c + 3.24)
            offset = max(0, c - CENTRES[2])
            k = min(i, 2)
            name_y, unit_y = (49, 56.5, 64)[k] + offset, (49, 56.35, 63.65)[k] + offset
            self.put(row["productName"], 12, name_y, 10, (10.3, 45.1), vertical, "l")
            self.put(row["unit"], 53, unit_y, 10, (48.6, 55.83), vertical)
            self.put(str(row["quantity"]), 66.4, unit_y, 10, (58.9, 71.71), vertical)
            price = row["priceCents"]
            self.put(f"{price // 100}.{price % 100:02d}", 80.9, (48.8, 56.1, 63.35)[k] + offset,
                     10, (73.8, 86.64), vertical)
            self.amount(row["lineAmountCents"], (48.7, 55.9, 63.15)[k] + offset, vertical)
        if page == count:
            centre = CENTRES[len(rows) + 2]
            self.amount(sale["totals"]["receivableCents"], 85.45 + centre - CENTRES[5],
                        (centre - 3.24, centre + 3.24), total=True)
        # Turn the ink exactly once. In feed coordinates (x,y) -> (y,130-x).
        return self.ink.transpose(getattr(Image, "Transpose", Image).ROTATE_90)


def pdf_bytes(sheets):
    """Lossless, deterministic PDF using only black stencil masks at actual size."""
    width, height = (f"{mm * 72 / 25.4:.6f}" for mm in (190, 130))
    objects = [b"<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None >> >>", None]
    children = []
    for sheet in sheets:
        page = len(objects) + 1
        children.append(f"{page} 0 R")
        objects.append((f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] /Rotate 0 "
                        f"/Resources << /XObject << /Ink {page + 1} 0 R >> >> /Contents {page + 2} 0 R >>").encode())
        mask = zlib.compress(sheet.tobytes())
        objects.append((f"<< /Type /XObject /Subtype /Image /ImageMask true /BitsPerComponent 1 "
                        f"/Width {sheet.width} /Height {sheet.height} /Decode [1 0] /Interpolate false "
                        f"/Filter /FlateDecode /Length {len(mask)} >>\nstream\n").encode() + mask + b"\nendstream")
        draw = f"q 0 g {width} 0 0 {height} 0 0 cm /Ink Do Q".encode()
        objects.append(f"<< /Length {len(draw)} >>\nstream\n".encode() + draw + b"\nendstream")
    objects[1] = f"<< /Type /Pages /Count {len(children)} /Kids [{' '.join(children)}] >>".encode()
    output = io.BytesIO(b"")
    output.write(b"%PDF-1.6\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(output.tell())
        output.write(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = output.tell()
    output.write(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        output.write(f"{offset:010d} 00000 n \n".encode())
    output.write(f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return output.getvalue()


def render(envelope):
    sale = envelope.get("snapshot", envelope)
    day = validate(sale)
    pages = paginate(sale["items"])
    return pdf_bytes(Sheet().draw(sale, day, rows, n, len(pages)) for n, rows in enumerate(pages, 1))


if __name__ == "__main__":
    try:
        result = render(json.load(sys.stdin.buffer))
    except (ValueError, TypeError, AttributeError, KeyError, OSError, OverflowError) as exc:
        print("W49_OVERLAY_REJECTED", str(exc) if type(exc) is ValueError else type(exc).__name__, file=sys.stderr)
        sys.exit(1)
    sys.stdout.buffer.write(result)
