"""Published Gemini token prices (USD per 1,000,000 tokens), keyed by model id.

Cost tracking uses these rows so a pinned id is not priced as a different model.
``gemini-3.8-flash`` is $0.75 input / $3.75 output until 2027-01-01, then
$1.50 / $7.50. The newest row whose ``effective_on`` is on or before the
pricing instant wins. Rows with ``effective_on is None`` apply from the start
of time until a later dated row supersedes them.

Operator cost env vars (``GEMINI_FLASH_INPUT_COST_PER_MILLION`` and the matching
output / pro names) override the table for that tier, including the dated bump.
Unknown ids fall back to those settings defaults. There are no Gemini 4 rows.
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone
from typing import NamedTuple

_LOG = logging.getLogger(__name__)

_EPOCH = datetime.min.replace(tzinfo=timezone.utc)


class ModelRate(NamedTuple):
    input_per_million: float
    output_per_million: float
    effective_on: datetime | None = None


# Explicit ids only. ``gemini-flash-latest`` is the old listing alias Google
# routes to 3.8 Flash, kept so a leftover env pin still prices as 3.8 Flash.
_RATES: dict[str, tuple[ModelRate, ...]] = {
    "gemini-3.1-flash-lite": (ModelRate(0.25, 1.50),),
    "gemini-3.8-flash": (
        ModelRate(0.75, 3.75),
        ModelRate(1.50, 7.50, datetime(2027, 1, 1, tzinfo=timezone.utc)),
    ),
    "gemini-flash-latest": (
        ModelRate(0.75, 3.75),
        ModelRate(1.50, 7.50, datetime(2027, 1, 1, tzinfo=timezone.utc)),
    ),
    # Previous author id. The config comment documents $1.25 / $10.00 (<=200k).
    "gemini-2.5-pro": (ModelRate(1.25, 10.00),),
}


def rate_for_model(model: str, *, when: datetime | None = None) -> ModelRate | None:
    """Return the list price for ``model`` at ``when`` (default: now), or None."""
    rows = _RATES.get((model or "").strip().lower())
    if not rows:
        return None
    clock = when or datetime.now(timezone.utc)
    if clock.tzinfo is None:
        clock = clock.replace(tzinfo=timezone.utc)
    chosen: ModelRate | None = None
    chosen_at = _EPOCH
    for row in rows:
        start = row.effective_on or _EPOCH
        if start.tzinfo is None:
            start = start.replace(tzinfo=timezone.utc)
        if start <= clock and start >= chosen_at:
            chosen = row
            chosen_at = start
    return chosen


def effective_tier_rates(
    model: str,
    *,
    input_env: str,
    output_env: str,
    fallback_input: float,
    fallback_output: float,
    when: datetime | None = None,
) -> tuple[float, float]:
    """Table price for ``model``, unless that tier's cost env var is set."""
    table = rate_for_model(model, when=when)
    if input_env in os.environ and str(os.environ.get(input_env, "")).strip() != "":
        try:
            inp = float(os.environ[input_env])
        except ValueError:
            inp = table.input_per_million if table is not None else fallback_input
    elif table is not None:
        inp = table.input_per_million
    else:
        inp = fallback_input
    if output_env in os.environ and str(os.environ.get(output_env, "")).strip() != "":
        try:
            out = float(os.environ[output_env])
        except ValueError:
            out = table.output_per_million if table is not None else fallback_output
    elif table is not None:
        out = table.output_per_million
    else:
        out = fallback_output
    return inp, out


def usage_counts(meta: object) -> tuple[int, int, int]:
    """``(prompt, candidates, cached)`` from SDK usage_metadata or REST usageMetadata.

    ``cached`` is ``cachedContentTokenCount`` (SDK: ``cached_content_token_count``).
    Cached tokens are a subset of the prompt count; this does not subtract them.
    """
    if meta is None:
        return 0, 0, 0

    def _get(*names: str) -> int:
        raw: object = 0
        if isinstance(meta, dict):
            for name in names:
                if name in meta and meta[name] is not None:
                    raw = meta[name]
                    break
        else:
            for name in names:
                value = getattr(meta, name, None)
                if value is not None:
                    raw = value
                    break
        try:
            return int(raw or 0)
        except (TypeError, ValueError):
            return 0

    return (
        _get("prompt_token_count", "promptTokenCount"),
        _get("candidates_token_count", "candidatesTokenCount"),
        _get("cached_content_token_count", "cachedContentTokenCount"),
    )


def usage_tier_for_model(model: str) -> str:
    """Meter bucket for a model id.

    The ``pro`` bucket is the author/final pass (Gemini Pro or Gemini 3.8 Flash).
    Triage and the listing draft stay on the ``flash`` bucket.
    """
    from app.core.gemini_slots import model_family

    family = model_family(model)
    if family in {"pro", "flash38"}:
        return "pro"
    return "flash"


def log_gemini_usage(logger: logging.Logger, model: str, meta: object) -> None:
    """Log one generateContent call, including cached token count (0 when uncached)."""
    try:
        inp, out, cached = usage_counts(meta)
        logger.info(
            "Gemini usage model=%s input_tokens=%s output_tokens=%s cached_tokens=%s",
            (model or "").strip(),
            inp,
            out,
            cached,
        )
    except Exception:
        _LOG.debug("Gemini usage log failed", exc_info=True)
