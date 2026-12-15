"""Pinned Gemini model ids, dated prices, and cache-friendly part order."""

from __future__ import annotations

from datetime import datetime, timezone

from app.core.gemini import build_listing_contents, build_tape_audit_parts
from app.core.gemini_rates import (
    effective_tier_rates,
    rate_for_model,
    usage_counts,
    usage_tier_for_model,
)
from app.core.gemini_slots import model_family
from pipeline.pipeline import (
    DIVIDER_STATIC_PROMPT,
    GALLERY_STATIC_PROMPT,
    TRIAGE_STATIC_PROMPT,
    _active_triage_max_edge,
    _record_usage,
    build_divider_parts,
    build_gallery_text_parts,
    build_triage_parts,
    reset_usage_counters,
    usage_snapshot,
)


def test_no_gemini_4_prices() -> None:
    from app.core import gemini_rates

    assert all(not key.startswith("gemini-4") for key in gemini_rates._RATES)


def test_flash_lite_and_38_prices() -> None:
    lite = rate_for_model("gemini-3.1-flash-lite")
    assert lite is not None
    assert (lite.input_per_million, lite.output_per_million) == (0.25, 1.50)

    before = datetime(2026, 12, 15, tzinfo=timezone.utc)
    on_day = datetime(2027, 1, 1, tzinfo=timezone.utc)
    early = rate_for_model("gemini-3.8-flash", when=before)
    later = rate_for_model("gemini-3.8-flash", when=on_day)
    assert early is not None and later is not None
    assert (early.input_per_million, early.output_per_million) == (0.75, 3.75)
    assert (later.input_per_million, later.output_per_million) == (1.50, 7.50)
    alias = rate_for_model("gemini-flash-latest", when=on_day)
    assert alias is not None
    assert (alias.input_per_million, alias.output_per_million) == (1.50, 7.50)
    pro = rate_for_model("gemini-2.5-pro", when=on_day)
    assert pro is not None
    assert (pro.input_per_million, pro.output_per_million) == (1.25, 10.00)


def test_cost_env_overrides_dated_table(monkeypatch) -> None:
    monkeypatch.setenv("GEMINI_PRO_INPUT_COST_PER_MILLION", "9")
    monkeypatch.setenv("GEMINI_PRO_OUTPUT_COST_PER_MILLION", "11")
    inp, out = effective_tier_rates(
        "gemini-3.8-flash",
        input_env="GEMINI_PRO_INPUT_COST_PER_MILLION",
        output_env="GEMINI_PRO_OUTPUT_COST_PER_MILLION",
        fallback_input=0.75,
        fallback_output=3.75,
        when=datetime(2027, 6, 1, tzinfo=timezone.utc),
    )
    assert (inp, out) == (9.0, 11.0)


def test_author_model_uses_flash38_bucket_not_lite() -> None:
    assert model_family("gemini-3.1-flash-lite") == "flash"
    assert usage_tier_for_model("gemini-3.1-flash-lite") == "flash"
    assert model_family("gemini-3.8-flash") == "flash38"
    assert usage_tier_for_model("gemini-3.8-flash") == "pro"
    assert usage_tier_for_model("gemini-2.5-pro") == "pro"


def test_cached_tokens_are_metered() -> None:
    class _Meta:
        prompt_token_count = 1000
        candidates_token_count = 40
        cached_content_token_count = 800

    class _Response:
        usage_metadata = _Meta()

    reset_usage_counters()
    _record_usage("flash", _Response(), model="gemini-3.1-flash-lite")
    _record_usage(
        "pro",
        {
            "usageMetadata": {
                "promptTokenCount": 500,
                "candidatesTokenCount": 20,
                "cachedContentTokenCount": 100,
            }
        },
        model="gemini-3.8-flash",
    )
    snap = usage_snapshot()
    assert snap["flash_input"] == 1000
    assert snap["flash_output"] == 40
    assert snap["flash_cached"] == 800
    assert snap["flash_calls"] == 1
    assert snap["pro_input"] == 500
    assert snap["pro_cached"] == 100
    assert usage_counts(_Meta()) == (1000, 40, 800)


def test_triage_parts_put_static_rules_first(monkeypatch) -> None:
    monkeypatch.setenv("GEMINI_CACHE_FRIENDLY_PROMPTS", "1")
    one = build_triage_parts("a.jpg", "IMG-A")
    two = build_triage_parts("b.jpg", "IMG-B")
    assert one[0] == two[0] == TRIAGE_STATIC_PROMPT
    assert "a.jpg" not in one[0]
    assert one[1] == "IMG-A"
    assert one[-1] == "The preceding image filename is: a.jpg"
    monkeypatch.setenv("GEMINI_CACHE_FRIENDLY_PROMPTS", "0")
    legacy = build_triage_parts("a.jpg", "IMG-A")
    assert legacy[0] == "IMG-A"
    assert "The preceding image filename is: a.jpg" in legacy[1]


def test_divider_and_gallery_prefixes_match_across_lots(monkeypatch) -> None:
    monkeypatch.setenv("GEMINI_CACHE_FRIENDLY_PROMPTS", "1")
    first = build_divider_parts("lot-a.jpg", ["BEFORE:", "IMG"])
    second = build_divider_parts("lot-b.jpg", ["BEFORE:", "OTHER"])
    assert first[0] == second[0] == DIVIDER_STATIC_PROMPT
    assert first[-1] == "CANDIDATE filename: lot-a.jpg"
    assert "lot-a.jpg" not in first[0]

    hints_a = [{"filename": "a.jpg", "photo_role": "hero"}]
    hints_b = [{"filename": "b.jpg", "photo_role": "tape"}]
    gal_a = build_gallery_text_parts(hints_a, ["a.jpg"])
    gal_b = build_gallery_text_parts(hints_b, ["b.jpg"])
    assert gal_a[0] == gal_b[0] == GALLERY_STATIC_PROMPT
    assert "a.jpg" not in gal_a[0]
    assert "a.jpg" in gal_a[1]
    assert "b.jpg" in gal_b[1]


def test_listing_and_tape_keep_variable_text_last() -> None:
    one = build_listing_contents(manifest_tag="job-1", image_part="IMG", cache_friendly=True)
    two = build_listing_contents(
        manifest_tag="job-2",
        image_part="IMG2",
        focus_part="CROP",
        cache_friendly=True,
    )
    assert one[0] == two[0]
    assert "job-1" not in one[0]
    assert one[1] == "IMG"
    assert one[-1] == "Manifest / batch tag: job-1"
    assert two[-1] == "Manifest / batch tag: job-2"
    legacy = build_listing_contents(manifest_tag="job-1", image_part="IMG", cache_friendly=False)
    assert legacy[0].startswith("Manifest / batch tag: job-1")
    assert legacy[1] == "IMG"

    tape = build_tape_audit_parts("MS10", "IMG", cache_friendly=True)
    assert "MS10" not in tape[0]["text"]
    assert tape[1] == "IMG"
    assert tape[-1]["text"] == "Claimed lot marking: 'MS10'"
    old = build_tape_audit_parts("MS10", "IMG", cache_friendly=False)
    assert old[0]["text"].startswith("Audit: Is the lot marking 'MS10' clearly visible on estate lot tape?")
    assert old[1] == "IMG"


def test_triage_long_edge_follows_synced_env(monkeypatch) -> None:
    monkeypatch.setenv("TRIAGE_IMAGE_MAX_EDGE", "1280")
    assert _active_triage_max_edge() == 1280
