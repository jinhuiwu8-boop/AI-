"""Offline W49C registration trial, using the original monochrome PDF mask.

No spooler, credential, HTTP, DB or file output. The runtime, W49C renderer,
source document and reprint path are deliberately not modified by this module.
Coordinates here are pixels in a 190 x 130 mm landscape feed image.
"""
from functools import lru_cache
import hashlib
import hmac
import re
import types
import zlib
from pathlib import Path

from PIL import Image


HERE = Path(__file__).resolve().parent
RENDERER = HERE.parents[2] / 'tools' / 'render_w49_overlay.py'
RENDERER_SHA = '92281bb0a43f1d01ae39dc238bc3ab2d3423bb1e574c943f27923e8039351cfe'
TRIAL = 'W49C-USB1-IP110-OFFSET-01'
FEED = (4489, 3071)
MOVE = (-74, -90)
LABEL = (-12, 4)  # upright, relative to the global movement
YUAN_AND_POINT = (-3, 0)
SPLIT = 354  # 15 mm in the unprinted gap between the page mark and the customer
STRIDE = (FEED[0] + 7) // 8
MASK_BYTES = STRIDE * FEED[1]
STREAM = re.compile(rb'/Filter /FlateDecode /Length ([1-9][0-9]{0,6}) >>\nstream\n')
# W49C_OBSERVE on the synthetic order. Hundredths of one mm, upright.
BOXES = (
    (5211,508,7374,800), (2015,3141,5092,3505), (9321,3221,10037,3475),
    (10557,3221,10883,3471), (11387,3225,11713,3475), (1211,4601,4419,4927),
    (5139,4605,5461,4922), (6561,4635,6722,4897), (7755,4618,8411,4884),
    (10769,4618,10922,4872), (11226,4622,11391,4867), (8818,6700,9821,7111),
    (10748,6742,11408,7047),
)


def require(condition, code):
    if not condition:
        raise ValueError(code)


def digest(b):
    return hashlib.sha256(b).hexdigest()


@lru_cache(maxsize=1)
def renderer():
    source = RENDERER.read_bytes()
    require(digest(source) == RENDERER_SHA, 'RENDERER_CHANGED')
    module = types.ModuleType('frozen_w49c')
    exec(compile(source, str(RENDERER), 'exec'), vars(module))
    require(module.FEED_SIZE == FEED and module.DPI == 600, 'PAGE_SETUP')
    return module


def _mask(pdf, match):
    n = int(match[1])
    i = match.end()
    require(n <= MASK_BYTES + 4096 and pdf[i+n:].startswith(b'\nendstream'), 'STREAM_SIZE')
    decoder = zlib.decompressobj()
    try:
        raw = decoder.decompress(pdf[i:i+n], MASK_BYTES + 1)
    except zlib.error:
        raise ValueError('MASK_STREAM') from None
    require(len(raw) == MASK_BYTES and decoder.eof and not decoder.unused_data, 'MASK_SIZE')
    # Only the high bit of the last byte in each row is printable.
    require(not any(v & 127 for v in raw[STRIDE-1::STRIDE]), 'PADDING')
    return Image.frombytes('1', FEED, raw)


def _read(pdf, pages):
    require(type(pdf) is bytes and 0 < len(pdf) <= 16 * 1024 * 1024, 'SIZE')
    require(type(pages) is int and 1 <= pages <= 10, 'PAGE_COUNT')
    headers = list(STREAM.finditer(pdf))
    require(len(headers) == pages, 'STREAM_COUNT')
    masks = [_mask(pdf, match) for match in headers]
    # Re-emission must match byte-for-byte, including header, page size, CTM,
    # rotation, stream encoding, trailer and xref. Refuse foreign or edited PDFs.
    require(renderer().pdf_bytes(masks) == pdf, 'UNEXPECTED_PDF')
    return masks


def _business_shift(feed):
    require(feed.mode == '1' and feed.size == FEED, 'MASK_LAYOUT')
    width, height = FEED
    # The mark is already near the unprintable leading edge. It must stay put.
    mark = feed.crop((0, 0, SPLIT, height))
    head = mark.getbbox()
    require(head and head[0] >= 110 and head[2] <= 245, 'PAGE_MARK')
    content = feed.crop((SPLIT, 0, width, height))
    box = content.getbbox()
    require(box, 'EMPTY_OVERLAY')
    left, top, right, bottom = box
    left += SPLIT
    right += SPLIT
    # In every original W49C sheet the earliest business ink is the date or
    # customer, and the rightmost date glyph is fixed. Reject a second shift.
    # A nonzero fen digit can extend farther right than the date. Only the
    # header band supplies the X anchor, even on a full page.
    header = feed.crop((SPLIT, 0, 950, height)).getbbox()
    require(header and 685 <= left <= 815 and 270 <= header[1] <= 370, 'SOURCE_ANCHORS')
    x, y = left + MOVE[0], top + MOVE[1]
    x1, y1 = right + MOVE[0], bottom + MOVE[1]
    # Guard printable margins independently of PIL.paste, which otherwise
    # silently crops out-of-bounds ink. These are conservative offline guards.
    require(x >= SPLIT and y >= 70 and x1 <= width - 81 and y1 <= height - 120,
            'OUTSIDE_PRINTABLE_AREA')
    result = Image.new('1', FEED)
    result.paste(mark, (0, 0))
    result.paste(feed.crop((left, top, right, bottom)), (x, y))
    require(result.crop((0, 0, SPLIT, height)).tobytes() == mark.tobytes() and
            result.crop((x, y, x1, y1)).tobytes() == content.crop(box).tobytes() and
            result.histogram() == feed.histogram(), 'INK_CHANGED')
    return result


def _total_840(feed):
    """Extra breathing space for the label and decimal on this one-line total.

    Keep the semicolon, jiao and all item prices in the global adjustment.
    The 8 and its point translate together, so the decimal gap is unchanged.
    Do not reuse these two windows on totals with more than one yuan digit.
    """
    upright = feed.transpose(getattr(Image, 'Transpose', Image).ROTATE_270)
    changed = upright.copy()
    # Each window is bounded by a clear gap in the known source ink.
    for lo, hi, delta in ((87,96.85,LABEL), (106.4,111.25,YUAN_AND_POINT)):
        rect = (round(lo*3071/130), round(66.4*4489/190),
                round(hi*3071/130), round(73.9*4489/190))
        group = upright.crop(rect)
        bounds = group.getbbox()
        require(bounds, 'MISSING_TOTAL')
        l,t,r,b = bounds
        dx,dy = delta
        require(0 < l+dx < r+dx < group.width and
                0 < t+dy < b+dy < group.height, 'TOTAL_LIMIT')
        changed.paste(0, rect)
        changed.paste(group.crop(bounds), (rect[0]+l+dx, rect[1]+t+dy))
    require(changed.histogram() == upright.histogram(), 'TOTAL_INK_CHANGED')
    return changed.transpose(getattr(Image, 'Transpose', Image).ROTATE_90)


def _derive(masks, *, two_bottles=False):
    if two_bottles:
        require(len(masks) == 1, 'SINGLE_PAGE_ONLY')
        masks = [_total_840(masks[0])]
    result = [_business_shift(img) for img in masks]
    pdf = renderer().pdf_bytes(result)
    decoded = _read(pdf, len(masks))
    require(all(a.tobytes() == b.tobytes() for a,b in zip(result,decoded)), 'ROUND_TRIP')
    return pdf


def trial_840(source, frozen_sha256):
    """Derive one independent preview from a verified source. Never overwrite it.

    The caller must supply the original digest from the existing document
    record. The meter is tied to the one known, single-page mask. It is not
    a general customer, order or device authorization mechanism.
    """
    require(type(source) is bytes and type(frozen_sha256) is str and
            re.fullmatch('[0-9a-f]{64}', frozen_sha256) and
            hmac.compare_digest(digest(source), frozen_sha256), 'FROZEN_DIGEST')
    masks = _read(source, 1)
    # No font substitutions. Reject even a visually similar new rendering.
    upright = masks[0].transpose(getattr(Image, 'Transpose', Image).ROTATE_270)
    for box in BOXES:
        rect = tuple(round(v * n / m) for v, n, m in
                     zip(box, (3071,4489,3071,4489), (13000,19000,13000,19000)))
        part = upright.crop(rect)
        require(part.getbbox() == (0,0,*part.size), 'ORIGINAL_GEOMETRY')
        upright.paste(0, rect)
    require(upright.getbbox() is None, 'EXTRA_INK')
    derived = _derive(masks, two_bottles=True)
    require(derived != source, 'UNCHANGED')
    return derived, dict(trial=TRIAL, sourceSha256=frozen_sha256, previewSha256=digest(derived),
                         pageCount=1, feedPixels=list(FEED), shiftPixels=list(MOVE),
                         pageMarkMoved=False, relativeUprightLabelPixels=list(LABEL),
                         relativeUprightYuanPointPixels=list(YUAN_AND_POINT),
                         calibrationStatus='UNVALIDATED', scope='PREVIEW_ONLY')


def synthetic_preview(sale):
    """Regression tests and local previews only. No frozen document input."""
    require(isinstance(sale, dict) and sale.get('testOnly') is True, 'SYNTHETIC_ONLY')
    model = renderer()
    source = model.render(sale)
    masks = _read(source, len(model.paginate(sale['items'])))
    rows = sale['items']
    sample = (len(rows) == 1 and rows[0]['quantity'] == 2 and rows[0]['priceCents'] == 420
              and sale['totals']['receivableCents'] == 840)
    return source, _derive(masks, two_bottles=sample)
