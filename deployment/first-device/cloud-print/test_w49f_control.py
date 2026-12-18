"""Rebuild just the synthetic 840-cent control in memory. Never sends or writes a PDF."""
from pathlib import Path
import json
import unittest
from layout_review import Sheet, model
from offset_preview import synthetic_preview


class SameControl(unittest.TestCase):
    def test_840(self):
        sale = dict(testOnly=True, type="SALE", createdAt="2026-12-15T04:00:00Z",
                    customerName="示例·好运便利店",
                    items=[dict(lineId="1", productName="示例啤酒 500ml×24", unit="瓶",
                                quantity=2, priceCents=420, lineAmountCents=840)],
                    totals=dict(goodsCents=840, creditCents=0, waiverCents=0,
                                roundingCents=0, receivableCents=840))
        grid = json.loads(Path(__file__).with_name("synthetic-grid-mm.json").read_bytes())["rows"]
        original, derived = synthetic_preview(sale)
        sheet = Sheet(grid)
        page = sheet.draw(sale, model.validate(sale), sale["items"], 1, 1)
        self.assertEqual(derived, model.pdf_bytes([page]))
        self.assertNotEqual(derived, original)
        self.assertEqual(original, model.render(sale))
        self.assertEqual(page.histogram()[255], sum(v["ink"] for v in sheet.layers))
        self.assertEqual([v["text"] for v in sheet.layers if v["total"]], list("合计；84."))
        self.assertFalse(any(v["cell"] == "amountFen" for v in sheet.layers))


if __name__ == "__main__":
    unittest.main()
