"""Printable inventory sheet: SKU, description, and a thumbnail per lot."""

from __future__ import annotations

import io
import re
from collections import defaultdict
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps
from sqlalchemy.orm import Session

from app.catalog_storage import resolve_catalog_storage_path
from app.models import Lot, Photo, Sale
from app.services.sale_zip_export import pick_lot_hero_photo
from app.services.thumbnail_image import thumbnail_jpeg_bytes

# Letter page at 150 dpi. One point is 150/72 ≈ 2.08 pixels.
PAGE_W, PAGE_H = 1275, 1650
MARGIN = 40
# Five lots fill one page. SKU ~18pt, lot title ~14pt, description ~12.5pt.
LOTS_PER_PAGE = 5
FONT_TITLE = 40
FONT_META = 22
FONT_SKU = 38
FONT_HEAD = 30
FONT_BODY = 26
TITLE_LINES = 2
BODY_LINES = 4
GAP = 8
_LEADING = 4

_FONT_DIR = Path(__file__).resolve().parent.parent / "assets" / "fonts"


def _font(size: int, *, bold: bool = False) -> ImageFont.FreeTypeFont:
    """Scalable face shipped with the app. A missing face must not fall back to Pillow's tiny bitmap font."""
    bundled_name = "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"
    candidates = [_FONT_DIR / bundled_name]
    system_roots = (
        Path("/usr/share/fonts/truetype/dejavu"),
        Path("/usr/share/fonts/truetype/liberation"),
        Path("/usr/share/fonts/truetype/freefont"),
    )
    system_names = (
        ("DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf", "FreeSansBold.ttf")
        if bold
        else ("DejaVuSans.ttf", "LiberationSans-Regular.ttf", "FreeSans.ttf")
    )
    for root in system_roots:
        for name in system_names:
            candidates.append(root / name)
    for path in candidates:
        if path.is_file():
            return ImageFont.truetype(str(path), size)
    raise RuntimeError("Inventory sheet font is missing (expected DejaVu Sans)")


def _step(font: ImageFont.ImageFont) -> int:
    ascent, descent = font.getmetrics()
    return int(ascent + descent + _LEADING)


def _plain(text: str | None) -> str:
    raw = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    raw = re.sub(r"<[^>]+>", " ", raw)
    raw = re.sub(r"[ \t]+", " ", raw)
    return raw.strip()


def _wrap(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont, max_w: int, max_lines: int) -> list[str]:
    words = (text or "").split()
    if not words:
        return []
    lines: list[str] = []
    cur = ""
    leftover = False

    def width(s: str) -> int:
        box = draw.textbbox((0, 0), s, font=font)
        return box[2] - box[0]

    def ellipsize(s: str) -> str:
        t = s.rstrip()
        while t and width(t + "…") > max_w:
            t = t[:-1]
        return (t + "…") if t else "…"

    for i, word in enumerate(words):
        trial = word if not cur else f"{cur} {word}"
        if width(trial) <= max_w:
            cur = trial
            continue
        if cur:
            lines.append(cur)
            cur = word
        else:
            lines.append(ellipsize(word))
            cur = ""
        if len(lines) >= max_lines:
            leftover = i < len(words) - 1 or bool(cur)
            break
    if cur and len(lines) < max_lines:
        lines.append(cur)
        cur = ""
    elif cur:
        leftover = True
    if leftover and lines:
        lines[-1] = ellipsize(lines[-1].rstrip("…"))
    return lines[:max_lines]


def _load_thumb(photo: Photo | None, size: int) -> Image.Image:
    blank = Image.new("RGB", (size, size), (38, 38, 42))
    if photo is None:
        return blank
    try:
        src = resolve_catalog_storage_path(photo.storage_path)
        raw = thumbnail_jpeg_bytes(src, size)
        im = Image.open(io.BytesIO(raw))
        im = ImageOps.exif_transpose(im)
        if im.mode != "RGB":
            im = im.convert("RGB")
        im.thumbnail((size, size), Image.Resampling.LANCZOS)
        canvas = Image.new("RGB", (size, size), (24, 24, 27))
        x = (size - im.size[0]) // 2
        y = (size - im.size[1]) // 2
        canvas.paste(im, (x, y))
        return canvas
    except Exception:
        return blank


def _sku_sort_key(lot: Lot) -> tuple:
    sku = (lot.sku or "").strip()
    return (sku.upper() == "", sku.upper(), lot.created_at or "")


def _row_height(font_sku: ImageFont.ImageFont, font_head: ImageFont.ImageFont, font_body: ImageFont.ImageFont) -> int:
    return _step(font_sku) + TITLE_LINES * _step(font_head) + BODY_LINES * _step(font_body) + 12


def build_sale_inventory_pdf(
    db: Session,
    *,
    sale: Sale,
    account_id: str,
) -> bytes:
    lots = (
        db.query(Lot)
        .filter(Lot.account_id == account_id, Lot.sale_id == sale.id)
        .all()
    )
    lots = sorted(lots, key=_sku_sort_key)
    photos_by_lot: dict[str, list[Photo]] = defaultdict(list)
    if lots:
        rows = (
            db.query(Photo)
            .filter(Photo.account_id == account_id, Photo.lot_id.in_([lot.id for lot in lots]))
            .all()
        )
        for photo in rows:
            if photo.lot_id:
                photos_by_lot[photo.lot_id].append(photo)

    font_title = _font(FONT_TITLE, bold=True)
    font_meta = _font(FONT_META)
    font_sku = _font(FONT_SKU, bold=True)
    font_head = _font(FONT_HEAD, bold=True)
    font_body = _font(FONT_BODY)
    row_h = _row_height(font_sku, font_head, font_body)
    thumb_size = row_h - 12

    pages: list[Image.Image] = []
    page = Image.new("RGB", (PAGE_W, PAGE_H), (255, 255, 255))
    draw = ImageDraw.Draw(page)
    sale_name = (sale.name or "Sale").strip() or "Sale"
    header_y = 28
    name_lines = _wrap(draw, sale_name, font_title, PAGE_W - 2 * MARGIN, 1)
    draw.text((MARGIN, header_y), name_lines[0] if name_lines else "Sale", font=font_title, fill=(20, 20, 22))
    header_y += _step(font_title)
    draw.text(
        (MARGIN, header_y),
        f"Inventory sheet · {len(lots)} lot{'s' if len(lots) != 1 else ''} · SKU, photo, description",
        font=font_meta,
        fill=(80, 80, 86),
    )
    y = header_y + _step(font_meta) + 8
    text_x = MARGIN + thumb_size + 16
    text_w = PAGE_W - MARGIN - text_x
    on_page = 0

    def flush() -> None:
        nonlocal page, draw, y, on_page
        pages.append(page)
        page = Image.new("RGB", (PAGE_W, PAGE_H), (255, 255, 255))
        draw = ImageDraw.Draw(page)
        y = MARGIN
        on_page = 0

    if not lots:
        draw.text((MARGIN, y + 12), "No lots in this sale.", font=font_body, fill=(80, 80, 86))
        pages.append(page)
    else:
        for lot in lots:
            if on_page >= LOTS_PER_PAGE or y + row_h > PAGE_H - MARGIN:
                flush()
            hero = pick_lot_hero_photo(photos_by_lot.get(lot.id, []))
            thumb = _load_thumb(hero, thumb_size)
            thumb_y = y + max(0, (row_h - thumb_size) // 2)
            page.paste(thumb, (MARGIN, thumb_y))
            sku = (lot.sku or "").strip() or "—"
            title = _plain(lot.auction_title) or "—"
            desc = _plain(lot.professional_description)
            ty = y
            draw.text((text_x, ty), sku, font=font_sku, fill=(16, 16, 18))
            ty += _step(font_sku)
            title_lines = _wrap(draw, title, font_head, text_w, TITLE_LINES)
            for line in title_lines:
                draw.text((text_x, ty), line, font=font_head, fill=(32, 32, 36))
                ty += _step(font_head)
            # Keep the description block aligned when a title is short.
            ty += (TITLE_LINES - len(title_lines)) * _step(font_head)
            body_lines = _wrap(draw, desc, font_body, text_w, BODY_LINES) if desc else ["No description."]
            for line in body_lines:
                draw.text((text_x, ty), line, font=font_body, fill=(55, 55, 60))
                ty += _step(font_body)
            draw.line((MARGIN, y + row_h - 4, PAGE_W - MARGIN, y + row_h - 4), fill=(220, 220, 224), width=2)
            y += row_h + GAP
            on_page += 1
        pages.append(page)

    out = io.BytesIO()
    first, rest = pages[0], pages[1:]
    first.save(out, format="PDF", save_all=bool(rest), append_images=rest, resolution=150.0)
    return out.getvalue()
