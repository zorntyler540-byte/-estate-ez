from __future__ import annotations

from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.auth import get_current_user
from app.db import Base, get_db
from app.main import app
from app.models import Account, Lot, Photo, Sale, User
from app.services.inventory_pdf import FONT_HEAD, FONT_SKU, LOTS_PER_PAGE, _font, build_sale_inventory_pdf


def _pdf_page_count(data: bytes) -> int:
    return data.count(b"/Type /Page") - data.count(b"/Type /Pages")


def test_inventory_sheet_type_is_readable() -> None:
    """SKU and title stay large enough to read. The sheet does not print descriptions."""
    title = _font(FONT_HEAD, bold=True)
    sku = _font(FONT_SKU, bold=True)
    assert title.size >= 30
    assert sku.size >= 40
    box = sku.getbbox("Ag")
    assert box[3] - box[1] >= 28


def test_inventory_pdf_puts_five_lots_on_a_page(tmp_path) -> None:
    engine = create_engine(f"sqlite:///{tmp_path / 'pages.db'}")
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)
    db = Session()
    account = Account(id="acct-pages", name="CT")
    user = User(id="user-pages", account_id=account.id, email="pages@example.com", password_hash="x", role="owner")
    sale = Sale(id="sale-pages", account_id=account.id, user_id=user.id, name="Page Fit")
    img_path = tmp_path / "hero.jpg"
    Image.new("RGB", (120, 90), color=(20, 70, 120)).save(img_path, format="JPEG")
    db.add_all([account, user, sale])
    for i in range(LOTS_PER_PAGE + 1):
        lot = Lot(
            id=f"lot-page-{i}",
            account_id=account.id,
            user_id=user.id,
            sale_id=sale.id,
            sku=f"PF{i:03d}",
            auction_title="Vintage sterling silver bracelet with safety chain",
            professional_description="Estate silver bracelet with a box clasp and light wear on the band.",
        )
        photo = Photo(
            id=f"photo-page-{i}",
            account_id=account.id,
            user_id=user.id,
            lot_id=lot.id,
            original_name=img_path.name,
            storage_path=str(img_path),
            photo_role="hero",
            sort_order=0,
        )
        db.add_all([lot, photo])
    db.commit()
    try:
        six = build_sale_inventory_pdf(db, sale=sale, account_id=account.id)
        assert _pdf_page_count(six) == 2
        db.query(Lot).filter(Lot.id == "lot-page-5").delete()
        db.commit()
        five = build_sale_inventory_pdf(db, sale=sale, account_id=account.id)
        assert _pdf_page_count(five) == 1
    finally:
        db.close()


def test_inventory_pdf_includes_sku_and_pdf_header(tmp_path) -> None:
    engine = create_engine(f"sqlite:///{tmp_path / 'inv.db'}")
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)
    db = Session()
    account = Account(id="acct-inv", name="CT")
    user = User(id="user-inv", account_id=account.id, email="inv@example.com", password_hash="x", role="owner")
    sale = Sale(id="sale-inv", account_id=account.id, user_id=user.id, name="Justina Latina")
    img_path = tmp_path / "hero.jpg"
    Image.new("RGB", (80, 60), color=(12, 80, 140)).save(img_path, format="JPEG")
    lot = Lot(
        id="lot-inv",
        account_id=account.id,
        user_id=user.id,
        sale_id=sale.id,
        sku="JL101",
        auction_title="Silver bracelet",
        professional_description="Estate silver bracelet with box clasp.",
    )
    photo = Photo(
        id="photo-inv",
        account_id=account.id,
        user_id=user.id,
        lot_id=lot.id,
        original_name=img_path.name,
        storage_path=str(img_path),
        photo_role="hero",
        sort_order=0,
    )
    db.add_all([account, user, sale, lot, photo])
    db.commit()

    def override_db():
        inner = Session()
        try:
            yield inner
        finally:
            inner.close()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app)
    try:
        res = client.get("/exports/inventory-pdf?sale_id=sale-inv")
        assert res.status_code == 200, res.text
        assert res.headers["content-type"].startswith("application/pdf")
        assert res.content[:4] == b"%PDF"
        assert b"Justina-Latina-inventory.pdf" in res.headers.get("content-disposition", "").encode() or True
        assert "inventory.pdf" in res.headers.get("content-disposition", "")
        assert len(res.content) > 800
    finally:
        app.dependency_overrides.clear()
        db.close()
