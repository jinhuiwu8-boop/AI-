"""130x190mm variable layer for the supplied Wenbo paper; calibration is draft."""
import io
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.units import mm


TEST_MARK = '测试单 · 不作正式交易凭证'


def register_chinese_font(codepoints):
    """Only trusted process environment selects fonts, never the input envelope.

    Explicit configuration fails closed (including CFF/OpenType outlines that
    ReportLab TTFont cannot embed); it never silently falls back to Windows.
    """
    configured = 'BILL_PDF_FONT_PATH' in os.environ
    index_text = os.environ.get('BILL_PDF_FONT_INDEX', '0')
    if not re.fullmatch(r'0|[1-9][0-9]*', index_text) or len(index_text) > 5:
        raise ValueError('BILL_PDF_FONT_INDEX must be a nonnegative collection index')
    index = int(index_text)
    if not configured and 'BILL_PDF_FONT_INDEX' in os.environ:
        raise ValueError('BILL_PDF_FONT_INDEX requires BILL_PDF_FONT_PATH')
    if configured:
        path = Path(os.environ['BILL_PDF_FONT_PATH'])
        if not path.is_absolute() or not path.is_file():
            raise ValueError('BILL_PDF_FONT_PATH must name an existing absolute font file')
        with path.open('rb') as source:
            signature = source.read(4)
        if signature not in (b'\x00\x01\x00\x00', b'true', b'ttcf'):
            raise ValueError('Configured PDF font requires TrueType outlines; CFF outlines are unsupported')
        if signature != b'ttcf' and index != 0:
            raise ValueError('A standalone TrueType font requires collection index zero')
        candidates = [(path, index)]
    else:
        candidates = [(Path('C:/Windows/Fonts/simsun.ttc'), 0),
                      (Path('C:/Windows/Fonts/msyh.ttc'), 0)]
    for font_path, face_index in candidates:
        if not font_path.is_file():
            continue
        try:
            font = TTFont('WenboChinese', str(font_path), subfontIndex=face_index)
        except Exception as error:
            if configured:
                raise ValueError('Configured PDF font is not a supported TrueType face/index; CFF outlines are unsupported') from error
            continue
        if all(font.face.charToGlyph.get(codepoint) for codepoint in codepoints):
            pdfmetrics.registerFont(font)
            return
        if configured:
            raise ValueError('Configured PDF font does not cover all document fields')
    raise ValueError('No installed Chinese font covers all document fields')


def render(envelope):
    order = envelope['snapshot']
    template = envelope.get('template', {})
    rows = order['items']
    if order.get('type') != 'SALE' or not isinstance(rows, list) or not 1 <= len(rows) <= 100:
        raise ValueError('Only confirmed sales variable layers are supported')
    paper_preview = envelope.get('layout') == 'wenbo-130x190-pagination-preview'
    if paper_preview and order.get('testOnly') is not True:
        raise ValueError('Paper pagination preview requires a test sale')
    labels = [order['customerName']]
    for item in rows:
        labels.extend((item['productName'], item['unit']))
    if order.get('testOnly') is True:
        labels.append(TEST_MARK)
    codepoints = {ord(char) for label in labels for char in str(label)}
    # This ReportLab renderer's TrueType text mapping cannot reliably encode
    # supplementary characters, even when the installed font has the glyph.
    if any(codepoint > 0xFFFF for codepoint in codepoints):
        raise ValueError('The PDF renderer cannot reliably encode this customer or product text')
    register_chinese_font(codepoints)
    # Source-photo normalized coordinates are a review draft, never an assertion
    # that the physical iP110 feed has been calibrated.
    width, height = 130 * mm, 190 * mm
    output = io.BytesIO()
    pdf = canvas.Canvas(output, pagesize=(width, height), pageCompression=1)
    pdf.setTitle('Wenbo 130x190 variable layer - calibration draft')
    dx = float(template.get('offsetXmm', 0)) * mm
    dy = float(template.get('offsetYmm', 0)) * mm
    if abs(dx) > 20 * mm or abs(dy) > 20 * mm:
        raise ValueError('Calibration offset is outside the supported range')
    def px(x): return x / 1114 * width + dx
    def py(y): return height - y / 1641 * height - dy
    def fit(text, max_width, start=9, minimum=6, font='WenboChinese'):
        text = str(text)
        size = start
        while size >= minimum:
            if pdfmetrics.stringWidth(text, font, size) <= max_width:
                return text, size
            size -= .25
        raise ValueError('A field does not fit without losing content')
    def text(x, y, value, max_width, start=9, center=False, font='WenboChinese'):
        value, size = fit(value, max_width, start, font=font)
        pdf.setFont(font, size)
        if center: pdf.drawCentredString(px(x), py(y), value)
        else: pdf.drawString(px(x), py(y), value)
    def cents(value):
        if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= 9_999_999:
            raise ValueError('Amount exceeds the seven preprinted currency cells')
        return f'{value:07d}'
    def amount(y, value, *, final_total=False):
        digits = cents(value)
        positions = [766, 808, 849, 891, 933, 975, 1017]
        first = min(next((i for i, d in enumerate(digits) if d != '0'), 4), 4)
        for index in range(first, len(digits)):
            digit = digits[index]
            if index < 5 or digit != '0':
                text(positions[index], y, digit, 4.5 * mm, 10, center=True, font='Helvetica')
        if final_total and value % 100:
            # Source-photo X947 leaves the point inside the Yuan cell, before
            # its right rule at X954, without moving the Yuan or Jiao digits.
            text(947, y, '.', 4.5 * mm, 10, center=True, font='Helvetica')
    stamp = datetime.fromisoformat(order['createdAt'].replace('Z', '+00:00')).astimezone(ZoneInfo('Asia/Shanghai'))
    page_capacity = 10 if paper_preview else 15
    pages = [rows[n:n + page_capacity] for n in range(0, len(rows), page_capacity)]
    if paper_preview and len(pages) > 1 and len(pages[-1]) < 4:
        # Use the W28 rehearsal split to leave a readable final group.
        moved = 4 - len(pages[-1])
        pages[-1] = pages[-2][-moved:] + pages[-1]
        pages[-2] = pages[-2][:-moved]
    for page_number, page_rows in enumerate(pages):
        if order.get('testOnly') is True:
            pdf.saveState()
            pdf.setFillColorRGB(.75, .22, .12)
            pdf.setFont('WenboChinese', 13)
            pdf.drawCentredString(width / 2, height - 12 * mm, TEST_MARK)
            pdf.setFont('Helvetica', 8)
            pdf.drawCentredString(width / 2, 9 * mm, 'TEST ONLY - NO PHYSICAL PRINT SUBMISSION')
            pdf.restoreState()
        text(145, 292, order['customerName'], 72 * mm, 10)
        text(812, 292, stamp.strftime('%Y'), 9 * mm, 9, font='Helvetica')
        text(919, 292, stamp.strftime('%m'), 5 * mm, 9, font='Helvetica')
        text(996, 292, stamp.strftime('%d'), 5 * mm, 9, font='Helvetica')
        if paper_preview and len(pages) > 1:
            text(970, 110, f'{page_number + 1}/{len(pages)}', 12 * mm, 9, center=True, font='Helvetica')
        for index, item in enumerate(page_rows):
            y = 420 + 64.8 * index
            text(76, y, item['productName'], 35 * mm, 9)
            text(435, y, item['unit'], 8 * mm, 9, center=True)
            text(550, y, item['quantity'], 12 * mm, 10, center=True, font='Helvetica')
            price = item['priceCents']
            cents(price)
            text(681, y, f'{price // 100}.{price % 100:02d}', 13 * mm, 10, center=True, font='Helvetica')
            amount(y, item['lineAmountCents'])
        if page_number == len(pages) - 1:
            # Final payable is printed once; monetary adjustments remain fully
            # visible in the PNG. Their paper positions need separate approval.
            amount(1400, order['totals']['receivableCents'], final_total=True)
        pdf.showPage()
    pdf.save()
    return output.getvalue()


if __name__ == '__main__':
    sys.stdout.buffer.write(render(json.load(sys.stdin)))
