"""Local only. Measure W49 ink, deriving cell roles before moving any type.

There is no printer client or PDF writer here. Results are for synthetic,
unvalidated previews against the fixed W23 stationery only.
"""
import math
from types import SimpleNamespace

from PIL import Image
from offset_preview import renderer, require

model=renderer()
MM=25.4/model.DPI
PAPER_ERROR=(-3.79,3.085)  # only a working estimate from the first sheet
AMOUNTS=('Wan','Qian','Bai','Shi','Yuan','Jiao','Fen')
MOVE=(90,-74)


class Glyph:
    """Capture only the non-empty ink emitted by the pinned typesetter."""
    def paste(self,colour,rect,mask):
        require(colour==255 and mask.mode=='1','MASK')
        bbox=mask.getbbox()
        require(bbox is not None,'EMPTY')
        self.mask=mask.crop(bbox)
        self.box=tuple(z+rect[i%2] for i,z in enumerate(bbox))


class Sheet(model.Sheet):
    def __init__(self,grid):
        super().__init__()
        self.grid=grid
        self.layers=[]
        self.total=False
        self.cents=None
        self.semicolonEnd=None

    def amount(self,cents,y,vertical,total=False):
        self.total,self.cents=total,cents
        try:super().amount(cents,y,vertical,total)
        finally:self.total,self.cents=False,None

    def locate(self,text,x,vertical):
        if vertical[1]<=10:return None,'mark'
        if vertical[1]<=36:return None,'header'
        center=sum(vertical)/2
        index=min(range(len(model.CENTRES)),key=lambda i:abs(center-model.CENTRES[i]))
        require(abs(center-model.CENTRES[index])<0.001,'ROW')
        if self.cents is None:
            return index,('product' if x<46 else 'unit' if x<57 else 'quantity' if x<73 else 'unitPrice')
        if self.total and text=='合计':return index,'unitPrice'
        if text in ('合','计','；','.'):
            require(self.total,'NOT_TOTAL')
            return index,{'合':'amountWan','计':'amountQian','；':'amountBai','.':'amountYuan'}[text]
        col=min(range(7),key=lambda i:abs(x-model.MONEY_X[i]))
        require(abs(x-model.MONEY_X[col])<0.4 and text in '0123456789','COLUMN')
        return index,'amount'+AMOUNTS[col]

    def put(self,text,x,y,pt,band,vertical,align='m',width=1):
        g=Glyph()
        model.Sheet.put(SimpleNamespace(ink=g),text,x,y,pt,band,vertical,align,width)
        row,cell=self.locate(text,x,vertical)
        dx,dy=MOVE
        if cell=='mark':dx,dy=0,0
        if self.total:
            if text in ('合','计'):dx,dy=78,-70
            if cell=='amountYuan' and self.cents%100:dx=87
            if cell=='amountBai' and self.semicolonEnd is not None:
                dx=max(dx,self.semicolonEnd+math.ceil(0.50/MM)-g.box[0])
            if text=='；':self.semicolonEnd=g.box[2]+dx
        frame=None
        if row is not None:
            frame=self.grid[row]['cells'][cell]['clearInteriorBoxMm']
            if cell=='unitPrice' and not self.total:
                dx=min(dx,math.floor((frame[2]-.50-PAPER_ERROR[0])/MM)-g.box[2])
        dest=tuple(z+(dx,dy)[i%2] for i,z in enumerate(g.box))
        require(0<=dest[0]<dest[2]<=self.ink.width and 0<=dest[1]<dest[3]<=self.ink.height,'PAGE')
        require(self.ink.crop(dest).getbbox() is None,'COLLISION')
        self.ink.paste(255,dest,g.mask)
        require(self.ink.crop(dest).tobytes()==g.mask.tobytes(),'INK')
        box=[n*MM+PAPER_ERROR[i%2] for i,n in enumerate(dest)]
        margin=None
        if frame:
            margin=min(box[0]-frame[0],box[1]-frame[1],frame[2]-box[2],frame[3]-box[3])
            require(margin>0,'GRID')
        self.layers.append(dict(row=row,cell=cell,total=self.total,text=text,originalPx=g.box,
                                move=(dx,dy),ink=g.mask.histogram()[255],marginMm=margin))


def measure(sale,grid):
    require(sale.get('testOnly') is True and sale.get('type')=='SALE','SYNTHETIC_ONLY')
    day=model.validate(sale)
    pages=model.paginate(sale['items'])
    for n,rows in enumerate(pages,1):
        sheet=Sheet(grid)
        page=sheet.draw(sale,day,rows,n,len(pages))
        require(page.size==model.FEED_SIZE and page.mode=='1','ORIENTATION')
        total_rows={v['row'] for v in sheet.layers if v['total']}
        require(total_rows==({len(rows)+2} if n==len(pages) else set()),'TOTAL_ROW')
        require(page.histogram()[255]==sum(v['ink'] for v in sheet.layers),'PAGE_INK')
        yield sheet.layers
