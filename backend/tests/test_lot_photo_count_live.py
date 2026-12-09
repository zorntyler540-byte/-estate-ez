"""Dashboard and split/merge menus must show photos actually on the lot.

The stored ``lots.photo_count`` column can stay 0 after cataloging while Photo
rows are linked. ``GET /lots`` is what the dashboard column and the lot-page
destination dropdown both read.
"""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.auth import get_current_user
from app.core.lotting import LotOutput
from app.db import Base, get_db
from app.main import app
from app.models import Account, Lot, Photo, Sale, User
from app.services.processing import _finalize_open_lot


def _session(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'counts.db'}")
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)
    return Session


def _seed(db):
    account = Account(id="acct-count", name="CT")
    user = User(
        id="user-count",
        account_id=account.id,
        email="counts@example.com",
        password_hash="x",
        role="owner",
    )
    sale = Sale(id="sale-count", account_id=account.id, user_id=user.id, name="Count Sale")
    stale = Lot(
        id="lot-stale",
        account_id=account.id,
        user_id=user.id,
        sale_id=sale.id,
        sku="STALE",
        auction_title="Lot with photos and a zero count",
        photo_count=0,
    )
    ready = Lot(
        id="lot-ready",
        account_id=account.id,
        user_id=user.id,
        sale_id=sale.id,
        sku="READY",
        auction_title="Count already matches",
        photo_count=2,
    )
    empty = Lot(
        id="lot-empty",
        account_id=account.id,
        user_id=user.id,
        sale_id=sale.id,
        sku="EMPTY",
        auction_title="No photos",
        photo_count=0,
    )
    photos = [
        Photo(
            id=f"photo-stale-{i}",
            account_id=account.id,
            user_id=user.id,
            lot_id=stale.id,
            original_name=f"stale-{i}.jpg",
            storage_path=f"catalog/stale-{i}.jpg",
            sort_order=i,
        )
        for i in range(3)
    ]
    photos += [
        Photo(
            id=f"photo-ready-{i}",
            account_id=account.id,
            user_id=user.id,
            lot_id=ready.id,
            original_name=f"ready-{i}.jpg",
            storage_path=f"catalog/ready-{i}.jpg",
            sort_order=i,
        )
        for i in range(2)
    ]
    photos.append(
        Photo(
            id="photo-unlinked",
            account_id=account.id,
            user_id=user.id,
            lot_id=None,
            original_name="loose.jpg",
            storage_path="catalog/loose.jpg",
            sort_order=0,
        )
    )
    db.add_all([account, user, sale, stale, ready, empty, *photos])
    db.commit()
    ready = db.get(Lot, "lot-ready")
    ready.ai_regenerate_started_at = datetime.now(timezone.utc)
    db.commit()
    return user


def test_list_lots_reports_linked_photos_when_stored_count_is_zero(tmp_path) -> None:
    Session = _session(tmp_path)
    db = Session()
    user = _seed(db)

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
        res = client.get("/lots?sale_id=sale-count&sort=created_asc&limit=500&offset=0")
        assert res.status_code == 200, res.text
        by_id = {row["id"]: row["photo_count"] for row in res.json()}
        assert by_id["lot-stale"] == 3
        assert by_id["lot-ready"] == 2
        assert by_id["lot-empty"] == 0
        flags = {row["id"]: row["ai_regenerating"] for row in res.json()}
        assert flags["lot-stale"] is False
        assert flags["lot-ready"] is True
    finally:
        app.dependency_overrides.clear()
        db.close()

    check = Session()
    try:
        assert check.get(Lot, "lot-stale").photo_count == 3
        assert check.get(Lot, "lot-ready").photo_count == 2
        assert check.get(Lot, "lot-empty").photo_count == 0
    finally:
        check.close()


def test_finalize_open_lot_counts_photos_actually_attached(tmp_path) -> None:
    Session = _session(tmp_path)
    db = Session()
    account = Account(id="acct-fin", name="CT")
    user = User(
        id="user-fin",
        account_id=account.id,
        email="fin@example.com",
        password_hash="x",
        role="owner",
    )
    sale = Sale(id="sale-fin", account_id=account.id, user_id=user.id, name="Finalize")
    photo = Photo(
        id="photo-fin",
        account_id=account.id,
        user_id=user.id,
        lot_id=None,
        original_name="chair.jpg",
        storage_path="catalog/chair.jpg",
        sort_order=0,
    )
    db.add_all([account, user, sale, photo])
    db.commit()
    try:
        drafted = LotOutput(
            sku="CH1",
            auction_title="Wooden chair",
            professional_description="",
            photo_count=0,
        )
        _, _, persisted = _finalize_open_lot(
            db, account.id, user.id, drafted, [photo.id], sale.id
        )
        db.commit()
        assert persisted is not None
        assert persisted.photo_count == 1
        assert db.get(Photo, photo.id).lot_id == persisted.id
    finally:
        db.close()
