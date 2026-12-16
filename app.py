# app.py
# Project: Exoplanet Physics & Machine Learning Research Workbench
# NASA Exoplanet Archive TAP-based supervised machine learning research prototype.
# Flask backend: ML pipeline, physics checks, TIC lookup, history, reports, and API routes.
# The UI is separated into templates/index.html and static/css + static/js.

import html
import io
import json
import math
import os
import re
import webbrowser
import threading
import time
import traceback
import uuid
from datetime import datetime, timezone

import joblib
import numpy as np
import pandas as pd
import requests
from flask import Flask, Response, jsonify, render_template, request, send_file
from sklearn.cluster import AgglomerativeClustering
from sklearn.ensemble import RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.metrics import (
    accuracy_score,
    adjusted_rand_score,
    average_precision_score,
    balanced_accuracy_score,
    brier_score_loss,
    confusion_matrix,
    f1_score,
    normalized_mutual_info_score,
    precision_score,
    recall_score,
    roc_auc_score,
    silhouette_score,
)
from sklearn.model_selection import StratifiedGroupKFold, StratifiedKFold
from sklearn.neighbors import NearestNeighbors
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

# -----------------------------------------------------------------------------
# Configuration and constants
# -----------------------------------------------------------------------------

# Vercel Functions have a read-only deployment filesystem; /tmp is instance-local scratch space.
IS_VERCEL = os.environ.get("VERCEL") == "1" or bool(os.environ.get("VERCEL_ENV"))
DEFAULT_APP_HOME = "/tmp/exoplanet-classifier" if IS_VERCEL else os.path.dirname(os.path.abspath(__file__))
BASE_DIR = os.path.abspath(os.environ.get("EXOPLANET_APP_HOME") or DEFAULT_APP_HOME)
DATA_DIR = os.path.join(BASE_DIR, "data")
MODEL_DIR = os.path.join(BASE_DIR, "models")
REPORT_DIR = os.path.join(BASE_DIR, "reports")

MODEL_PATH = os.path.join(MODEL_DIR, "model_bundle.joblib")
MODEL_METADATA_PATH = os.path.join(MODEL_DIR, "model_metadata.json")
MANIFEST_PATH = os.path.join(DATA_DIR, "manifest.json")
HISTORY_PATH = os.path.join(DATA_DIR, "history.csv")
SHARES_PATH = os.path.join(DATA_DIR, "shared_planets.json")

HISTORY_LOCK = threading.Lock()
SHARES_LOCK = threading.Lock()

HISTORY_COLUMNS = [
    "timestamp", "report_id", "identifier", "tic_id", "source",
    "pl_orbper", "pl_trandurh", "pl_trandep", "pl_rade", "pl_insol", "pl_eqt",
    "st_tmag", "st_dist", "st_teff", "st_logg", "st_rad",
    "prediction", "prob_planet_like", "prob_false_positive_like",
    "tree_votes_planet", "tree_votes_false", "nearest_cluster",
    "actual_disposition", "notes",
]

TAP_URL = "https://exoplanetarchive.ipac.caltech.edu/TAP/sync"

TOI_TABLE = "toi"
REFERENCE_TABLE = "pscomppars"

TOI_COLUMNS = [
    "toi",
    "tid",
    "tfopwg_disp",
    "pl_orbper",
    "pl_trandurh",
    "pl_trandep",
    "pl_rade",
    "pl_insol",
    "pl_eqt",
    "st_tmag",
    "st_dist",
    "st_teff",
    "st_logg",
    "st_rad",
    "toi_created",
    "rowupdate",
]

REFERENCE_COLUMNS = [
    "pl_name",
    "hostname",
    "pl_orbper",
    "pl_orbsmax",
    "pl_rade",
    "pl_bmasse",
    "st_teff",
    "st_rad",
    "st_mass",
    "discoverymethod",
    "disc_year",
    "pl_controv_flag",
]

BASE_FEATURES = [
    "pl_orbper",
    "pl_trandurh",
    "pl_trandep",
    "pl_rade",
    "pl_insol",
    "pl_eqt",
    "st_tmag",
    "st_dist",
    "st_teff",
    "st_logg",
    "st_rad",
]

DERIVED_FEATURES = [
    "duration_fraction",
    "radius_ratio_catalog",
    "expected_transit_depth_ppm",
    "relative_depth_discrepancy",
]

FEATURE_COLUMNS = BASE_FEATURES + DERIVED_FEATURES

LABEL_MAP = {
    "CP": 1,
    "KP": 1,
    "FP": 0,
    "FA": 0,
}

EXCLUDED_DISPOSITIONS = {"PC", "APC"}

R_EARTH_KM = 6371.0
R_SUN_KM = 695700.0

POSITIVE_FIELDS = {
    "pl_orbper",
    "pl_trandurh",
    "pl_trandep",
    "pl_rade",
    "pl_insol",
    "pl_eqt",
    "st_dist",
    "st_teff",
    "st_rad",
}

UNIT_MAP = {
    "pl_orbper": "days",
    "pl_trandurh": "hours",
    "pl_trandep": "ppm",
    "pl_rade": "Earth radii",
    "pl_insol": "Earth flux",
    "pl_eqt": "K",
    "st_tmag": "mag",
    "st_dist": "pc",
    "st_teff": "K",
    "st_logg": "log10(cm/s^2)",
    "st_rad": "Solar radii",
}

DEFAULT_CONFIDENCE_THRESHOLD = 0.60
MAX_CSV_ROWS = 2000
MAX_TIC_LOOKUP = 500
REQUEST_TIMEOUT = (30, 180)

TAP_MAX_ATTEMPTS = 3
TAP_BACKOFF_BASE = 3.0

CLOUDFLARE_TRANSIENT_CODES = {520, 521, 522, 523, 524, 525, 526}

USER_AGENT = (
    "ExoplanetClassifierResearchPrototype/1.0 "
    "(Python requests; local academic use; NASA Exoplanet Archive TAP)"
)

APP_STATE = {
    "toi_raw": None,
    "ref_raw": None,
    "toi_clean": None,
    "ref_clean": None,
    "bundle": None,
    "manifest": {},
    "last_refresh_attempt": None,
    "last_refresh_success": None,
    "last_error": None,
    "last_diagnostic": None,
}

REFRESH_LOCK = threading.Lock()

REFRESH_PROGRESS = {
    "active": False,
    "stage": None,
    "message": "",
    "detail": "",
    "stats": {},
    "events": [],
    "data_previews": [],
    "percent": 0,
    "started_at": None,
    "finished_at": None,
    "started_clock": None,
    "elapsed_seconds": 0,
    "error": None,
    "ok": None,
}
REFRESH_PROGRESS_LOCK = threading.Lock()


def set_refresh_progress(stage=None, message=None, percent=None, *,
                         active=None, finished=False, error=None, ok=None,
                         detail=None, stats=None, data_previews=None):
    """Thread-safe progress update; callback-compatible with the training pipeline."""
    with REFRESH_PROGRESS_LOCK:
        previous_stage = REFRESH_PROGRESS.get("stage")
        stage_changed = stage is not None and stage != previous_stage
        changed = message is not None and message != REFRESH_PROGRESS.get("message")
        if stage_changed and stats is not None:
            REFRESH_PROGRESS["stats"] = {}
        if stage is not None:
            REFRESH_PROGRESS["stage"] = stage
        if message is not None:
            REFRESH_PROGRESS["message"] = message
        if detail is not None:
            REFRESH_PROGRESS["detail"] = detail
        if stats is not None:
            current_stats = dict(REFRESH_PROGRESS.get("stats") or {})
            current_stats.update(stats)
            REFRESH_PROGRESS["stats"] = current_stats
        if data_previews is not None:
            REFRESH_PROGRESS["data_previews"] = data_previews
        if percent is not None:
            REFRESH_PROGRESS["percent"] = float(percent)
        if active is not None:
            REFRESH_PROGRESS["active"] = bool(active)
        if error is not None:
            REFRESH_PROGRESS["error"] = error
        if ok is not None:
            REFRESH_PROGRESS["ok"] = ok
        if changed:
            events = list(REFRESH_PROGRESS.get("events") or [])
            events.append({"time": utc_now_iso(), "stage": stage or REFRESH_PROGRESS.get("stage"), "message": message})
            REFRESH_PROGRESS["events"] = events[-12:]
        if finished:
            REFRESH_PROGRESS["finished_at"] = utc_now_iso()
            started_clock = REFRESH_PROGRESS.get("started_clock")
            if started_clock is not None:
                REFRESH_PROGRESS["elapsed_seconds"] = round(max(0.0, time.monotonic() - started_clock), 2)


app = Flask(__name__, template_folder="templates", static_folder="static", static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = (4 * 1024 * 1024) if IS_VERCEL else (16 * 1024 * 1024)
app.config["JSON_SORT_KEYS"] = False


# -----------------------------------------------------------------------------
# General utilities
# -----------------------------------------------------------------------------

def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def utc_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def ensure_dirs() -> None:
    for directory in (DATA_DIR, MODEL_DIR, REPORT_DIR):
        os.makedirs(directory, exist_ok=True)


def atomic_write_text(path: str, text: str) -> None:
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp_path, path)


def atomic_joblib_dump(obj, path: str) -> None:
    tmp_path = f"{path}.tmp"
    joblib.dump(obj, tmp_path)
    os.replace(tmp_path, path)


def read_json_file(path: str, default=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return default


def sanitize_json(obj):
    if obj is None:
        return None
    if isinstance(obj, (str, bool)):
        return obj
    if isinstance(obj, np.bool_):
        return bool(obj)
    if isinstance(obj, (int, np.integer)):
        return int(obj)
    if isinstance(obj, (float, np.floating)):
        value = float(obj)
        return value if math.isfinite(value) else None
    if isinstance(obj, dict):
        return {str(key): sanitize_json(value) for key, value in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [sanitize_json(value) for value in obj]
    if isinstance(obj, (pd.Timestamp, datetime)):
        return obj.isoformat()
    if isinstance(obj, np.ndarray):
        return [sanitize_json(value) for value in obj.tolist()]
    return str(obj)


def json_response(payload, status: int = 200):
    return Response(
        json.dumps(sanitize_json(payload), indent=2, allow_nan=False),
        status=status,
        mimetype="application/json",
    )


def json_error(message: str, status: int = 500, detail: str | None = None):
    payload = {"error": message}
    if detail:
        payload["detail"] = detail
    return json_response(payload, status=status)


def safe_float(value) -> float:
    if value is None:
        return np.nan
    if isinstance(value, str):
        value = value.strip()
        if value == "" or value.lower() in {"nan", "none", "null", "na"}:
            return np.nan
    try:
        result = float(value)
        return result if math.isfinite(result) else np.nan
    except (TypeError, ValueError):
        return np.nan


def parse_optional_float(value, field_name: str) -> float:
    if value is None:
        return np.nan
    if isinstance(value, str) and value.strip() == "":
        return np.nan
    try:
        result = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"Invalid numerical value for {field_name}: {value!r}")
    if not math.isfinite(result):
        raise ValueError(f"Non-finite numerical value for {field_name}: {value!r}")
    return result


def safe_int(value):
    try:
        number = float(value)
        return int(number) if math.isfinite(number) else None
    except (TypeError, ValueError):
        return None


def safe_str(value):
    if value is None:
        return None
    if isinstance(value, float) and math.isnan(value):
        return None
    text = str(value).strip()
    return None if text.lower() in {"", "nan", "none", "null"} else text


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


# -----------------------------------------------------------------------------
# Persistent history
# -----------------------------------------------------------------------------

def load_history() -> pd.DataFrame:
    if not os.path.exists(HISTORY_PATH) or os.path.getsize(HISTORY_PATH) == 0:
        return pd.DataFrame(columns=HISTORY_COLUMNS)
    try:
        df = pd.read_csv(HISTORY_PATH)
    except Exception:
        return pd.DataFrame(columns=HISTORY_COLUMNS)
    for col in HISTORY_COLUMNS:
        if col not in df.columns:
            df[col] = np.nan
    return df[HISTORY_COLUMNS]


def history_row_count() -> int:
    try:
        if not os.path.exists(HISTORY_PATH) or os.path.getsize(HISTORY_PATH) == 0:
            return 0
        with open(HISTORY_PATH, "r", encoding="utf-8") as f:
            return max(0, sum(1 for _ in f) - 1)
    except Exception:
        return 0


def append_history_rows(rows: list[dict]) -> None:
    if not rows:
        return
    with HISTORY_LOCK:
        file_exists = os.path.exists(HISTORY_PATH) and os.path.getsize(HISTORY_PATH) > 0
        df = pd.DataFrame(rows, columns=HISTORY_COLUMNS)
        csv_str = df.to_csv(index=False, header=not file_exists)
        with open(HISTORY_PATH, "a", encoding="utf-8", newline="") as f:
            f.write(csv_str)
            f.flush()
            os.fsync(f.fileno())


def build_history_row(report: dict, source: str, actual_disposition: str | None = None) -> dict:
    obj = report.get("object", {}) or {}
    model = report.get("model", {}) or {}
    inputs = report.get("input_measurements", {}) or {}
    hier = report.get("hierarchical_analysis", {}) or {}

    row = {
        "timestamp": obj.get("analysis_timestamp") or utc_now_iso(),
        "report_id": report.get("report_id"),
        "identifier": obj.get("identifier"),
        "tic_id": obj.get("tic_id"),
        "source": source,
        "prediction": model.get("prediction"),
        "prob_planet_like": model.get("probability_estimates", {}).get("planet_like"),
        "prob_false_positive_like": model.get("probability_estimates", {}).get("false_positive_like"),
        "tree_votes_planet": model.get("tree_votes", {}).get("planet_like"),
        "tree_votes_false": model.get("tree_votes", {}).get("false_positive_like"),
        "nearest_cluster": hier.get("nearest_cluster"),
        "actual_disposition": actual_disposition,
        "notes": None,
    }
    for col in BASE_FEATURES:
        entry = inputs.get(col, {})
        row[col] = entry.get("value") if isinstance(entry, dict) else None
    return row


def save_report_file(report: dict) -> str:
    report_id = report.get("report_id") or uuid.uuid4().hex
    report["report_id"] = report_id
    report_path = os.path.join(REPORT_DIR, f"{report_id}.json")
    atomic_write_text(
        report_path,
        json.dumps(sanitize_json(report), indent=2, allow_nan=False),
    )
    return f"/api/download-report?report_id={report_id}"


# -----------------------------------------------------------------------------
# Shared planets persistence
# -----------------------------------------------------------------------------

def sanitize_share_id(share_id: str) -> str | None:
    if not re.fullmatch(r"[0-9a-zA-Z_-]{6,40}", share_id or ""):
        return None
    return share_id


def load_shares() -> dict:
    data = read_json_file(SHARES_PATH, default={})
    return data if isinstance(data, dict) else {}


def save_shares(shares: dict) -> None:
    ensure_dirs()
    atomic_write_text(
        SHARES_PATH,
        json.dumps(sanitize_json(shares), indent=2, allow_nan=False),
    )


def _prediction_label_id(prediction: str | None) -> str:
    s = str(prediction or "").lower()
    if "planet_like" in s or s in {"planet", "confirmed"} or "mirip planet" in s:
        return "Lebih mirip contoh planet"
    if "false" in s or "positif palsu" in s or "bukan planet" in s or s == "fp":
        return "Lebih mirip contoh bukan planet"
    if "review" in s or "tinjau" in s or s == "uncertain":
        return "Perlu Ditinjau"
    return safe_str(prediction) or "Kandidat eksoplanet"


def build_share_record(payload: dict) -> dict:
    source_data = dict(payload or {})
    report_id = safe_str(source_data.get("report_id"))

    # Enrich from saved report file if report_id is present
    if report_id:
        rpath = safe_report_path(report_id)
        if rpath:
            rep = read_json_file(rpath, default=None)
            if isinstance(rep, dict):
                obj = rep.get("object") or {}
                mdl = rep.get("model") or {}
                probs = mdl.get("probability_estimates") or {}
                votes = mdl.get("tree_votes") or {}
                hier = rep.get("hierarchical_analysis") or {}
                inputs = rep.get("input_measurements") or {}
                source_data.setdefault("identifier", obj.get("identifier"))
                source_data.setdefault("tic_id", obj.get("tic_id"))
                source_data.setdefault("timestamp", obj.get("analysis_timestamp"))
                source_data.setdefault("prediction", mdl.get("prediction"))
                source_data.setdefault("prob_planet_like", probs.get("planet_like"))
                source_data.setdefault("prob_false_positive_like", probs.get("false_positive_like"))
                source_data.setdefault("tree_votes_planet", votes.get("planet_like"))
                source_data.setdefault("tree_votes_false", votes.get("false_positive_like"))
                source_data.setdefault("nearest_cluster", hier.get("nearest_cluster"))
                for col in BASE_FEATURES:
                    if source_data.get(col) is None and isinstance(inputs.get(col), dict):
                        source_data[col] = inputs[col].get("value")

    identifier = (
        safe_str(source_data.get("identifier"))
        or safe_str(source_data.get("object_id"))
        or safe_str(source_data.get("name"))
        or (f"TIC {safe_str(source_data.get('tic_id'))}" if safe_str(source_data.get("tic_id")) else None)
        or "Kandidat eksoplanet"
    )
    tic_raw = safe_str(source_data.get("tic_id")) or safe_str(source_data.get("tid"))
    tic_norm = normalize_tic_id(tic_raw) if tic_raw else None

    record = {
        "identifier": identifier,
        "name": identifier,
        "object_id": identifier,
        "tic_id": tic_norm or tic_raw,
        "prediction": safe_str(source_data.get("prediction")),
        "prob_planet_like": safe_float(source_data.get("prob_planet_like")),
        "prob_false_positive_like": safe_float(source_data.get("prob_false_positive_like")),
        "tree_votes_planet": safe_int(source_data.get("tree_votes_planet")),
        "tree_votes_false": safe_int(source_data.get("tree_votes_false")),
        "nearest_cluster": safe_int(source_data.get("nearest_cluster")),
        "actual_disposition": safe_str(source_data.get("actual_disposition")),
        "source": safe_str(source_data.get("source")) or "history",
        "timestamp": safe_str(source_data.get("timestamp")) or utc_now_iso(),
        "report_id": report_id,
        "note": (safe_str(source_data.get("note")) or "")[:280] or None,
        "shared_by": (safe_str(source_data.get("shared_by")) or "")[:80] or None,
        "shared_at": utc_now_iso(),
    }

    for col in BASE_FEATURES:
        val = safe_float(source_data.get(col))
        record[col] = val if math.isfinite(val) else None

    for pcol in ("prob_planet_like", "prob_false_positive_like"):
        if not math.isfinite(record[pcol]):
            record[pcol] = None

    return sanitize_json(record)


def find_share_record(share_id: str) -> dict | None:
    clean_id = sanitize_share_id(share_id)
    if not clean_id:
        return None
    with SHARES_LOCK:
        shares = load_shares()
        found = shares.get(clean_id)
    if isinstance(found, dict):
        return sanitize_json(found)

    # Fallback: check if share_id corresponds to a saved report_id
    rpath = safe_report_path(clean_id)
    if rpath:
        rec = build_share_record({"report_id": clean_id})
        rec["share_id"] = clean_id
        return rec

    # Fallback: check history.csv by report_id
    df = load_history()
    if not df.empty and "report_id" in df.columns:
        matches = df[df["report_id"].astype(str) == clean_id]
        if not matches.empty:
            row_dict = matches.iloc[-1].replace({np.nan: None}).to_dict()
            rec = build_share_record(row_dict)
            rec["share_id"] = clean_id
            return rec
    return None


def build_og_tags(share_record: dict | None) -> str:
    if not isinstance(share_record, dict):
        return ""
    name = share_record.get("identifier") or "Kandidat eksoplanet"
    pred_label = _prediction_label_id(share_record.get("prediction"))
    parts = [pred_label]
    prob = share_record.get("prob_planet_like")
    if isinstance(prob, (int, float)) and math.isfinite(prob):
        parts.append(f"Probabilitas Planet {prob * 100:.1f}%")
    if share_record.get("pl_rade") is not None:
        parts.append(f"Radius {share_record['pl_rade']:.2f} R⊕")
    if share_record.get("pl_eqt") is not None:
        parts.append(f"Suhu {share_record['pl_eqt']:.0f} K")
    if share_record.get("tic_id"):
        parts.append(f"TIC {share_record['tic_id']}")
    title = html.escape(f"{name} · Eksoplanet 3D & Klasifikasi NASA TESS", quote=True)
    desc = html.escape(" · ".join(parts), quote=True)
    return "\n".join([
        '<meta property="og:type" content="website" />',
        f'<meta property="og:title" content="{title}" />',
        f'<meta property="og:description" content="{desc}" />',
        '<meta name="twitter:card" content="summary" />',
        f'<meta name="twitter:title" content="{title}" />',
        f'<meta name="twitter:description" content="{desc}" />',
    ])


def safe_embed_json(obj) -> str:
    return json.dumps(sanitize_json(obj), ensure_ascii=False).replace("</", r"<\/")


# -----------------------------------------------------------------------------
# TIC lookup from NASA TOI table
# -----------------------------------------------------------------------------

def normalize_tic_id(value) -> str | None:
    """Normalize TIC identifiers without converting large IDs through float."""
    if value is None:
        return None
    text = str(value).strip().upper()
    text = re.sub(r"^TIC\s*", "", text)
    if text.endswith(".0"):
        text = text[:-2]
    if not text.isdigit():
        return None
    return text.lstrip("0") or "0"


def _format_toi_record(record: dict, tic_id: str) -> dict:
    features = {}
    for column in BASE_FEATURES:
        features[column] = safe_float(record.get(column))
        if not math.isfinite(features[column]):
            features[column] = None

    toi = safe_str(record.get("toi"))
    available = [key for key, value in features.items() if value is not None]
    missing = [key for key, value in features.items() if value is None]
    return {
        "object_id": f"TOI {toi}" if toi else f"TIC {tic_id}",
        "toi": toi,
        "tic_id": tic_id,
        "disposition": safe_str(record.get("tfopwg_disp")) or "UNKNOWN",
        "features": features,
        **features,
        "available_feature_count": len(available),
        "missing_features": missing,
        "usable_for_prediction": bool(available),
        "source": "NASA Exoplanet Archive TOI table",
    }


def lookup_tic_ids(tic_ids: list[str]) -> dict:
    """Resolve TIC IDs to one or more TOI records and expose model features flat."""
    clean_ids: list[str] = []
    invalid_ids: list[str] = []
    seen = set()
    for raw in tic_ids or []:
        original = str(raw).strip()
        if not original or original.lower() in {"nan", "none", "null"}:
            continue
        normalized = normalize_tic_id(original)
        if normalized is None:
            invalid_ids.append(original)
            continue
        if normalized not in seen:
            seen.add(normalized)
            clean_ids.append(normalized)

    results_by_tic: dict[str, list[dict]] = {tid: [] for tid in clean_ids}
    errors: dict[str, str] = {}

    cached = APP_STATE.get("toi_raw")
    if isinstance(cached, pd.DataFrame) and not cached.empty and "tid" in cached.columns:
        cached_ids = cached["tid"].map(normalize_tic_id)
        for tid in clean_ids:
            matches = cached.loc[cached_ids == tid]
            if not matches.empty:
                results_by_tic[tid].extend(matches.to_dict(orient="records"))

    unresolved = [tid for tid in clean_ids if not results_by_tic[tid]]
    batch_size = 50
    for i in range(0, len(unresolved), batch_size):
        batch = unresolved[i:i + batch_size]
        adql = (
            f"SELECT {', '.join(TOI_COLUMNS)} FROM toi "
            f"WHERE tid IN ({', '.join(batch)})"
        )
        try:
            df, _ = tap_query(adql, f"toi (TIC lookup, {len(batch)} IDs)", allow_empty=True)
        except Exception as exc:
            for tid in batch:
                errors[tid] = str(exc)
            continue
        if df.empty:
            continue
        for _, row in df.iterrows():
            tid = normalize_tic_id(row.get("tid"))
            if tid in results_by_tic:
                results_by_tic[tid].append(row.to_dict())

    results = []
    for tid in clean_ids:
        records = results_by_tic.get(tid, [])
        unique_records = {}
        for record in records:
            key = safe_str(record.get("toi")) or json.dumps(record, sort_keys=True, default=str)
            unique_records.setdefault(key, record)

        formatted = [_format_toi_record(rec, tid) for rec in unique_records.values()]
        formatted.sort(key=lambda item: item.get("toi") or "")

        if formatted:
            primary = formatted[0]
            results.append({
                **primary,
                "tic_id": tid,
                "found": True,
                "record_count": len(formatted),
                "tois": formatted,
            })
        elif tid in errors:
            results.append({
                "tic_id": tid,
                "found": False,
                "record_count": 0,
                "tois": [],
                "error": errors[tid],
            })
        else:
            results.append({
                "tic_id": tid,
                "found": False,
                "record_count": 0,
                "tois": [],
                "reason": (
                    "TIC ID valid, tetapi tidak memiliki kandidat pada tabel TOI. "
                    "Katalog TIC memuat bintang; klasifikasi transit memerlukan "
                    "parameter kandidat seperti periode, durasi, dan kedalaman transit."
                ),
            })

    for invalid in invalid_ids:
        results.append({
            "tic_id": invalid,
            "found": False,
            "record_count": 0,
            "tois": [],
            "error": "Format TIC ID tidak valid. Masukkan angka TIC, misalnya 261136712.",
        })

    return {
        "results": results,
        "summary": {
            "total": len(clean_ids) + len(invalid_ids),
            "found": sum(1 for item in results if item.get("found")),
            "not_found": sum(1 for item in results if not item.get("found")),
            "toi_records": sum(item.get("record_count", 0) for item in results),
        },
    }


# -----------------------------------------------------------------------------
# NASA Exoplanet Archive retrieval and snapshot persistence
# -----------------------------------------------------------------------------

def _is_cloudflare_transient(response: requests.Response) -> bool:
    if response is None or response.status_code not in CLOUDFLARE_TRANSIENT_CODES:
        return False
    content_type = (response.headers.get("Content-Type") or "").lower()
    if "application/json" in content_type:
        try:
            body = response.json()
            text = json.dumps(body).lower()
            return (
                "ssl" in text
                or "handshake" in text
                or "cloudflare" in text
                or "origin" in text
            )
        except Exception:
            pass
    text = (response.text or "").lower()
    return "cloudflare" in text or "ssl" in text or "handshake" in text


def tap_query(adql: str, table_name: str, *, allow_empty: bool = False) -> tuple[pd.DataFrame, str]:
    params = {"query": adql, "format": "json"}
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}

    last_exception: Exception | None = None
    response: requests.Response | None = None

    for attempt in range(TAP_MAX_ATTEMPTS):
        try:
            response = requests.get(
                TAP_URL,
                params=params,
                headers=headers,
                timeout=REQUEST_TIMEOUT,
            )
        except requests.RequestException as exc:
            last_exception = exc
            if attempt < TAP_MAX_ATTEMPTS - 1:
                time.sleep(TAP_BACKOFF_BASE * (2 ** attempt))
                continue
            raise RuntimeError(
                f"NASA TAP request failed for {table_name} after "
                f"{TAP_MAX_ATTEMPTS} attempts: {exc}"
            ) from exc

        if response.status_code == 200:
            break

        if _is_cloudflare_transient(response) or response.status_code >= 500:
            last_exception = RuntimeError(
                f"NASA TAP HTTP {response.status_code}: {response.text[:200]!r}"
            )
            if attempt < TAP_MAX_ATTEMPTS - 1:
                time.sleep(TAP_BACKOFF_BASE * (2 ** attempt))
                continue
            if response.status_code in CLOUDFLARE_TRANSIENT_CODES:
                raise RuntimeError(
                    f"NASA TAP returned HTTP {response.status_code} "
                    f"(Cloudflare transient error, often SSL handshake failure) "
                    f"for '{table_name}' after {TAP_MAX_ATTEMPTS} attempts. "
                    f"This is a temporary NASA/Cloudflare infrastructure issue, not "
                    f"a problem with your request or API key. The previously trained "
                    f"model and cached snapshots have been preserved. Please try again later."
                ) from last_exception
            raise RuntimeError(
                f"NASA TAP returned HTTP {response.status_code} for '{table_name}' "
                f"after {TAP_MAX_ATTEMPTS} attempts. Response preview: "
                f"{response.text[:300]!r}"
            ) from last_exception

        raise RuntimeError(
            f"NASA TAP returned HTTP {response.status_code} for '{table_name}'. "
            f"Response preview: {response.text[:300]!r}"
        )

    if response is None:
        raise RuntimeError(
            f"NASA TAP returned no response for '{table_name}'."
        ) from last_exception

    text = response.text.strip()
    if not text:
        raise RuntimeError(f"NASA TAP returned an empty response for {table_name}.")

    content_type = (response.headers.get("Content-Type") or "").lower()
    preview = text[:300].lower()
    if "text/html" in content_type or preview.startswith("<!doctype") or preview.startswith("<html"):
        raise RuntimeError(
            f"NASA TAP returned HTML instead of JSON for {table_name}. "
            f"Preview: {text[:300]!r}"
        )

    try:
        payload = response.json()
    except ValueError as exc:
        raise RuntimeError(
            f"NASA TAP returned malformed JSON for {table_name}. Preview: {text[:300]!r}"
        ) from exc

    if isinstance(payload, list):
        frame = pd.DataFrame(payload)
    elif (
        isinstance(payload, dict)
        and isinstance(payload.get("metadata"), list)
        and isinstance(payload.get("data"), list)
    ):
        names = [item.get("name") for item in payload["metadata"]]
        frame = pd.DataFrame(payload["data"], columns=names)
    elif isinstance(payload, dict):
        try:
            frame = pd.DataFrame(payload)
        except Exception as exc:
            raise RuntimeError(
                f"Unexpected NASA TAP JSON structure for {table_name}."
            ) from exc
    else:
        raise RuntimeError(
            f"Unexpected NASA TAP JSON type for {table_name}: {type(payload).__name__}"
        )

    if frame.empty and not allow_empty:
        raise RuntimeError(f"NASA TAP returned zero records for {table_name}.")

    frame.columns = [str(column).strip() for column in frame.columns]
    return frame, text


def fetch_toi() -> tuple[pd.DataFrame, str]:
    columns = ", ".join(TOI_COLUMNS)
    adql = f"SELECT {columns} FROM {TOI_TABLE}"
    return tap_query(adql, TOI_TABLE)


def fetch_reference() -> tuple[pd.DataFrame, str]:
    columns = ", ".join(REFERENCE_COLUMNS)
    adql = f"SELECT {columns} FROM {REFERENCE_TABLE}"
    return tap_query(adql, REFERENCE_TABLE)


def diagnose_nasa_connectivity() -> dict:
    probe_adql = "SELECT TOP 1 toi FROM toi"
    started = utc_now_iso()
    t0 = time.time()
    try:
        frame, _ = tap_query(probe_adql, "toi (connectivity probe)")
        elapsed = round(time.time() - t0, 3)
        return {
            "ok": True,
            "started_at": started,
            "elapsed_seconds": elapsed,
            "probe_records": int(len(frame)),
            "message": "NASA Exoplanet Archive TAP dapat diakses.",
        }
    except Exception as exc:
        elapsed = round(time.time() - t0, 3)
        return {
            "ok": False,
            "started_at": started,
            "elapsed_seconds": elapsed,
            "error": str(exc),
            "message": (
                "NASA Exoplanet Archive TAP saat ini tidak dapat diakses. "
                "Gangguan ini biasanya bersifat sementara pada infrastruktur NASA/Cloudflare. "
                "Model yang telah dilatih sebelumnya tetap dapat digunakan."
            ),
        }


def load_manifest() -> dict:
    manifest = read_json_file(MANIFEST_PATH, default={})
    return manifest if isinstance(manifest, dict) else {}


def save_manifest(manifest: dict) -> None:
    atomic_write_text(MANIFEST_PATH, json.dumps(sanitize_json(manifest), indent=2))


def snapshot_prefix(kind: str) -> str:
    return f"{kind}_snapshot_"


def raw_prefix(kind: str) -> str:
    return f"{kind}_raw_"


def save_snapshot(df: pd.DataFrame, kind: str, raw_text: str) -> dict:
    ensure_dirs()
    timestamp = utc_stamp()
    snapshot_name = f"{snapshot_prefix(kind)}{timestamp}.json"
    raw_name = f"{raw_prefix(kind)}{timestamp}.json"
    snapshot_path = os.path.join(DATA_DIR, snapshot_name)
    raw_path = os.path.join(DATA_DIR, raw_name)

    records = df.to_dict(orient="records")
    atomic_write_text(snapshot_path, json.dumps(sanitize_json(records), indent=2))
    atomic_write_text(raw_path, raw_text)

    manifest = load_manifest()
    manifest[kind] = {
        "timestamp": utc_now_iso(),
        "path": snapshot_path,
        "raw_path": raw_path,
        "records": int(len(df)),
    }
    save_manifest(manifest)
    APP_STATE["manifest"] = manifest

    return manifest[kind]


def find_latest_snapshot_path(kind: str) -> str | None:
    if not os.path.isdir(DATA_DIR):
        return None
    prefix = snapshot_prefix(kind)
    candidates = sorted(
        os.path.join(DATA_DIR, filename)
        for filename in os.listdir(DATA_DIR)
        if filename.startswith(prefix) and filename.endswith(".json")
    )
    return candidates[-1] if candidates else None


def load_snapshot(kind: str) -> pd.DataFrame | None:
    manifest = load_manifest()
    entry = manifest.get(kind) if isinstance(manifest, dict) else None
    path = entry.get("path") if isinstance(entry, dict) else None
    if not path or not os.path.exists(path):
        path = find_latest_snapshot_path(kind)
    if not path or not os.path.exists(path):
        return None
    records = read_json_file(path, default=None)
    if not isinstance(records, list) or not records:
        return None
    return pd.DataFrame(records)


# -----------------------------------------------------------------------------
# Data cleaning and physics-based feature engineering
# -----------------------------------------------------------------------------

def build_features(df: pd.DataFrame) -> pd.DataFrame:
    frame = df.copy()

    for column in BASE_FEATURES:
        if column not in frame.columns:
            frame[column] = np.nan
        frame[column] = pd.to_numeric(frame[column], errors="coerce")

    valid_duration = frame["pl_orbper"].gt(0) & frame["pl_trandurh"].notna()
    frame["duration_fraction"] = np.nan
    frame.loc[valid_duration, "duration_fraction"] = (
        frame.loc[valid_duration, "pl_trandurh"]
        / (frame.loc[valid_duration, "pl_orbper"] * 24.0)
    )

    valid_radius = frame["pl_rade"].gt(0) & frame["st_rad"].gt(0)
    frame["radius_ratio_catalog"] = np.nan
    frame.loc[valid_radius, "radius_ratio_catalog"] = (
        (frame.loc[valid_radius, "pl_rade"] * R_EARTH_KM)
        / (frame.loc[valid_radius, "st_rad"] * R_SUN_KM)
    )

    valid_ratio = frame["radius_ratio_catalog"].notna()
    frame["expected_transit_depth_ppm"] = np.nan
    frame.loc[valid_ratio, "expected_transit_depth_ppm"] = (
        frame.loc[valid_ratio, "radius_ratio_catalog"] ** 2 * 1e6
    )

    valid_depth = (
        frame["expected_transit_depth_ppm"].gt(0)
        & frame["pl_trandep"].notna()
    )
    frame["relative_depth_discrepancy"] = np.nan
    frame.loc[valid_depth, "relative_depth_discrepancy"] = (
        (frame.loc[valid_depth, "pl_trandep"] - frame.loc[valid_depth, "expected_transit_depth_ppm"])
        / frame.loc[valid_depth, "expected_transit_depth_ppm"]
    )

    frame = frame.replace([np.inf, -np.inf], np.nan)

    for column in FEATURE_COLUMNS:
        if column not in frame.columns:
            frame[column] = np.nan
        frame[column] = pd.to_numeric(frame[column], errors="coerce")

    return frame


def clean_toi(df: pd.DataFrame) -> pd.DataFrame:
    frame = df.copy()
    frame.columns = [str(column).strip() for column in frame.columns]

    for column in TOI_COLUMNS:
        if column not in frame.columns:
            frame[column] = np.nan

    numeric_columns = [
        column for column in TOI_COLUMNS
        if column not in {"toi", "tid", "tfopwg_disp", "toi_created", "rowupdate"}
    ]
    for column in numeric_columns:
        frame[column] = pd.to_numeric(frame[column], errors="coerce")

    frame["_row_key"] = frame["toi"].astype(str).str.strip()
    missing_toi = frame["toi"].isna() | frame["_row_key"].str.lower().isin({"", "nan", "none", "null"})
    frame.loc[missing_toi, "_row_key"] = "row_" + frame.index[missing_toi].astype(str)
    frame = frame.drop_duplicates(subset=["_row_key"], keep="first").copy()

    for column in ("pl_orbper", "pl_trandurh", "pl_trandep", "pl_rade", "st_rad"):
        if column in frame.columns:
            frame.loc[frame[column] <= 0, column] = np.nan

    disposition = frame["tfopwg_disp"].astype(str).str.strip().str.upper()
    disposition = disposition.replace({"": "UNKNOWN", "NAN": "UNKNOWN", "NONE": "UNKNOWN", "NULL": "UNKNOWN"})
    frame["tfopwg_disp"] = disposition

    frame["target"] = frame["tfopwg_disp"].map(LABEL_MAP)

    tid_string = frame["tid"].astype(str).str.strip()
    missing_tid = frame["tid"].isna() | tid_string.str.lower().isin({"", "nan", "none", "null"})
    frame["group_id"] = tid_string
    frame.loc[missing_tid, "group_id"] = "toi_" + frame.loc[missing_tid, "_row_key"].astype(str)

    frame = build_features(frame)
    return frame


def clean_reference(df: pd.DataFrame) -> pd.DataFrame:
    frame = df.copy()
    frame.columns = [str(column).strip() for column in frame.columns]

    for column in REFERENCE_COLUMNS:
        if column not in frame.columns:
            frame[column] = np.nan

    numeric_columns = [
        "pl_orbper", "pl_orbsmax", "pl_rade", "pl_bmasse",
        "st_teff", "st_rad", "st_mass", "disc_year", "pl_controv_flag",
    ]
    for column in numeric_columns:
        if column in frame.columns:
            frame[column] = pd.to_numeric(frame[column], errors="coerce")

    if "pl_name" in frame.columns:
        frame = frame.drop_duplicates(subset=["pl_name"], keep="first").copy()

    return frame


# -----------------------------------------------------------------------------
# Physics calculations for explainability
# -----------------------------------------------------------------------------

def compute_physics(raw_measurements: dict) -> dict:
    assumptions = [
        "Transit depth is assumed to be reported in ppm, matching the TOI table column pl_trandep.",
        "The catalog radius ratio assumes spherical bodies and ignores limb darkening, grazing geometry, stellar dilution, and correlated uncertainties.",
        "Relative depth discrepancy is a diagnostic only; it is not an absolute planet-versus-false-positive rule.",
    ]

    result = {
        "observed_depth_ppm": None,
        "transit_depth_fraction": None,
        "radius_ratio_from_depth": None,
        "radius_ratio_from_catalog": None,
        "expected_depth_ppm": None,
        "relative_depth_discrepancy": None,
        "duration_fraction": None,
        "kepler_calculation": None,
        "planetary_density": None,
        "assumptions": assumptions,
    }

    depth_ppm = safe_float(raw_measurements.get("pl_trandep"))
    if math.isfinite(depth_ppm) and depth_ppm > 0:
        result["observed_depth_ppm"] = depth_ppm
        delta = depth_ppm * 1e-6
        result["transit_depth_fraction"] = delta
        result["radius_ratio_from_depth"] = math.sqrt(delta)

    pl_rade = safe_float(raw_measurements.get("pl_rade"))
    st_rad = safe_float(raw_measurements.get("st_rad"))
    if math.isfinite(pl_rade) and pl_rade > 0 and math.isfinite(st_rad) and st_rad > 0:
        ratio = (pl_rade * R_EARTH_KM) / (st_rad * R_SUN_KM)
        result["radius_ratio_from_catalog"] = ratio
        expected_ppm = ratio ** 2 * 1e6
        result["expected_depth_ppm"] = expected_ppm
        if math.isfinite(depth_ppm) and expected_ppm > 0:
            result["relative_depth_discrepancy"] = (depth_ppm - expected_ppm) / expected_ppm

    period_days = safe_float(raw_measurements.get("pl_orbper"))
    duration_hours = safe_float(raw_measurements.get("pl_trandurh"))
    if (
        math.isfinite(period_days) and period_days > 0
        and math.isfinite(duration_hours) and duration_hours > 0
    ):
        result["duration_fraction"] = duration_hours / (period_days * 24.0)

    assumptions.append(
        "Kepler's third law was not evaluated because the TOI baseline feature set does not provide both stellar mass and planetary mass."
    )
    assumptions.append(
        "Planetary density was not evaluated because an independent planetary mass measurement is not available in the TOI baseline feature set."
    )

    return result


# -----------------------------------------------------------------------------
# Model training, evaluation, and hierarchical clustering
# -----------------------------------------------------------------------------

def make_pipeline() -> Pipeline:
    return Pipeline(
        steps=[
            (
                "imputer",
                SimpleImputer(
                    strategy="median",
                    add_indicator=True,
                    keep_empty_features=True,
                ),
            ),
            (
                "clf",
                RandomForestClassifier(
                    n_estimators=400,
                    class_weight="balanced_subsample",
                    random_state=42,
                    n_jobs=-1,
                    min_samples_leaf=2,
                ),
            ),
        ]
    )


def train_model(df: pd.DataFrame, training_snapshot: str, progress_cb=None) -> tuple[dict, dict]:
    labeled = df[df["target"].notna()].copy()
    if len(labeled) < 100:
        raise ValueError(
            f"Only {len(labeled)} resolved training records are available. "
            "At least 100 resolved CP/KP/FP/FA records are required."
        )

    y = labeled["target"].astype(int).to_numpy()
    if len(np.unique(y)) < 2:
        raise ValueError("Training data contains only one binary class; both planet and false-positive examples are required.")

    X = labeled[FEATURE_COLUMNS].astype(float)
    groups = labeled["group_id"].astype(str).to_numpy()

    non_missing = X.notna().sum()
    if (non_missing == 0).any():
        empty_features = non_missing[non_missing == 0].index.tolist()
        raise ValueError(
            "The following model features have no non-missing values in the training data: "
            + ", ".join(empty_features)
        )

    class_counts = np.bincount(y, minlength=2)
    if class_counts.min() < 2:
        raise ValueError("Each binary class must contain at least two training records.")

    n_groups = len(np.unique(groups))
    fallback_used = False
    cv_strategy = ""

    max_splits = min(5, int(class_counts.min()), n_groups)
    if n_groups >= 2 and max_splits >= 2:
        try:
            cv = StratifiedGroupKFold(n_splits=max_splits, shuffle=True, random_state=42)
            splits = list(cv.split(X, y, groups=groups))
            cv_strategy = (
                f"StratifiedGroupKFold(n_splits={max_splits}) grouped by TIC ID; "
                "missing TIC values fall back to a TOI-based group identifier."
            )
        except Exception:
            fallback_used = True
    else:
        fallback_used = True

    if fallback_used:
        max_splits = min(5, int(class_counts.min()))
        if max_splits < 2:
            raise ValueError("Insufficient class counts or host-star groups for cross-validation.")
        cv = StratifiedKFold(n_splits=max_splits, shuffle=True, random_state=42)
        splits = list(cv.split(X, y))
        cv_strategy = (
            f"StratifiedKFold(n_splits={max_splits}, shuffle=True, random_state=42). "
            "Insufficient host-star groups for grouped cross-validation; "
            "host-level leakage may inflate the reported metrics."
        )

    oof_pred = np.full(len(y), -1, dtype=int)
    oof_proba = np.full(len(y), np.nan, dtype=float)

    for fold_number, (train_index, test_index) in enumerate(splits, start=1):
        if progress_cb:
            fold_progress = 70 + (fold_number - 1) / max(1, len(splits)) * 13
            progress_cb(
                "training",
                f"Melatih fold {fold_number}/{len(splits)} · {len(train_index):,} data untuk belajar, {len(test_index):,} data untuk validasi…",
                fold_progress,
                detail=(
                    "Random Forest sedang membangun 400 decision tree pada bagian training fold. "
                    "Setiap fold memisahkan kelompok bintang/host bila data memungkinkan agar kandidat dari host yang sama tidak tersebar sembarang antara training dan validasi."
                ),
                stats={"cv_fold": fold_number, "cv_total_folds": len(splits),
                       "fold_training_rows": int(len(train_index)), "fold_validation_rows": int(len(test_index)),
                       "training_records": int(len(labeled)), "host_groups": int(n_groups)},
            )
        fold_pipeline = make_pipeline()
        fold_pipeline.fit(X.iloc[train_index], y[train_index])
        oof_pred[test_index] = fold_pipeline.predict(X.iloc[test_index])
        probabilities = fold_pipeline.predict_proba(X.iloc[test_index])
        positive_index = list(fold_pipeline.named_steps["clf"].classes_).index(1)
        oof_proba[test_index] = probabilities[:, positive_index]

    if (oof_pred < 0).any():
        raise RuntimeError("Out-of-fold predictions were not generated for every training record.")

    metrics = {}
    metrics["accuracy"] = float(accuracy_score(y, oof_pred))
    metrics["balanced_accuracy"] = float(balanced_accuracy_score(y, oof_pred))
    metrics["precision"] = float(precision_score(y, oof_pred, zero_division=0))
    metrics["recall"] = float(recall_score(y, oof_pred, zero_division=0))
    metrics["macro_f1"] = float(f1_score(y, oof_pred, average="macro", zero_division=0))
    per_class_f1 = f1_score(y, oof_pred, average=None, labels=[0, 1], zero_division=0)
    metrics["f1_false_positive_like"] = float(per_class_f1[0])
    metrics["f1_planet_like"] = float(per_class_f1[1])

    if len(np.unique(y)) == 2:
        metrics["roc_auc"] = float(roc_auc_score(y, oof_proba))
        metrics["average_precision"] = float(average_precision_score(y, oof_proba))
        metrics["brier_score"] = float(brier_score_loss(y, oof_proba))
    else:
        metrics["roc_auc"] = None
        metrics["average_precision"] = None
        metrics["brier_score"] = None

    matrix = confusion_matrix(y, oof_pred, labels=[0, 1]).tolist()

    if progress_cb:
        progress_cb(
            "training",
            f"Melatih model final dengan seluruh {len(labeled):,} data berlabel…",
            89,
            detail="Setelah evaluasi silang, pipeline final dilatih ulang menggunakan seluruh data berlabel agar dapat menerima kandidat baru. Proses ini juga membangun 400 decision tree.",
            stats={"final_training_rows": int(len(labeled)), "trees": 400,
                   "cv_accuracy": float(metrics["accuracy"]), "cv_macro_f1": float(metrics["macro_f1"])},
        )
    final_pipeline = make_pipeline()
    final_pipeline.fit(X, y)

    if progress_cb:
        progress_cb(
            "validation",
            f"Validasi silang selesai · accuracy {metrics['accuracy']:.3f}, macro-F1 {metrics['macro_f1']:.3f}; confusion matrix siap.",
            90,
            detail=(
                "Setiap record telah dinilai secara out-of-fold. Ringkasan accuracy, balanced accuracy, precision, recall, F1, ROC AUC, average precision, Brier score, dan confusion matrix sekarang tersedia untuk dibaca."
            ),
            stats={"oof_predictions": int(len(oof_pred)), "cv_total_folds": len(splits),
                   "class_planet_like": int(class_counts[1]), "class_false_positive_like": int(class_counts[0]),
                   "cv_accuracy": float(metrics['accuracy']), "cv_macro_f1": float(metrics['macro_f1'])},
        )

    try:
        feature_names_out = list(final_pipeline.named_steps["imputer"].get_feature_names_out())
    except Exception:
        feature_names_out = list(FEATURE_COLUMNS)

    importances = final_pipeline.named_steps["clf"].feature_importances_
    importance_pairs = sorted(
        zip(feature_names_out, importances),
        key=lambda item: item[1],
        reverse=True,
    )
    feature_importances = [
        {"feature": str(name), "importance": float(value)}
        for name, value in importance_pairs
    ]

    limitations = [
        "This is a research prototype, not an official exoplanet confirmation service.",
        "The TOI table contains identified TESS Objects of Interest, not every TESS star or every unsearched light curve.",
        "Labels are TFOPWG dispositions from the NASA Exoplanet Archive and may change as follow-up observations continue.",
        "PC and APC candidates are excluded from supervised training and are not automatically treated as planets.",
        "Missing measurements are median-imputed inside the pipeline; imputation uncertainty is not propagated.",
        "Grouped cross-validation by TIC reduces host-star leakage but does not eliminate astrophysical similarity between different stars.",
        "Random Forest probabilities are ensemble vote frequencies, not calibrated Bayesian posterior probabilities.",
        "Feature importance is global model behavior, not a causal explanation or an exact per-object attribution.",
        "Hierarchical clustering is an unsupervised similarity diagnostic and must not be interpreted as an independent confirmation method.",
        "Simplified transit-depth and radius-ratio comparisons ignore limb darkening, grazing geometry, stellar dilution, and correlated uncertainties.",
        "Raw, previously unreviewed TESS light curves would require a separate light-curve retrieval and transit-search pipeline outside this TOI-table classifier.",
    ]
    if fallback_used:
        limitations.append(
            "Cross-validation fell back to a stratified random split because grouped host-star folds were not feasible; "
            "reported metrics may be optimistic due to host-level leakage."
        )

    model_version = f"rf-{utc_stamp()}"
    training_distribution = {
        "planet_like": int((y == 1).sum()),
        "false_positive_like": int((y == 0).sum()),
    }

    bundle = {
        "pipeline": final_pipeline,
        "feature_columns": list(FEATURE_COLUMNS),
        "feature_names_out": feature_names_out,
        "model_version": model_version,
        "trained_at": utc_now_iso(),
        "training_snapshot": training_snapshot,
        "training_metrics": metrics,
        "confusion_matrix": matrix,
        "feature_importances": feature_importances,
        "training_distribution": training_distribution,
        "n_training_records": int(len(labeled)),
        "n_groups": int(n_groups),
        "cv_strategy": cv_strategy,
        "limitations": limitations,
    }

    metadata = {
        "model_version": model_version,
        "trained_at": bundle["trained_at"],
        "training_snapshot": training_snapshot,
        "n_training_records": int(len(labeled)),
        "n_groups": int(n_groups),
        "cv_strategy": cv_strategy,
        "metrics": metrics,
        "confusion_matrix": matrix,
        "feature_importances": feature_importances,
        "training_distribution": training_distribution,
        "limitations": limitations,
    }

    return bundle, metadata


def train_clustering(df: pd.DataFrame) -> tuple[dict, dict]:
    pool = df[df["target"].notna()].copy()
    if len(pool) < 20:
        raise ValueError("At least 20 resolved records are required for hierarchical clustering.")

    if len(pool) > 1500:
        pool = pool.sample(n=1500, random_state=42)

    X = pool[FEATURE_COLUMNS].astype(float)
    imputer = SimpleImputer(strategy="median", keep_empty_features=True)
    X_imputed = imputer.fit_transform(X)

    scaler = StandardScaler()
    X_scaled = scaler.fit_transform(X_imputed)

    n_clusters = 2
    if len(pool) < n_clusters:
        raise ValueError("Not enough samples for the requested number of clusters.")

    clusterer = AgglomerativeClustering(n_clusters=n_clusters, linkage="ward")
    cluster_labels = clusterer.fit_predict(X_scaled)

    try:
        silhouette = float(silhouette_score(X_scaled, cluster_labels))
    except Exception:
        silhouette = None

    y_true = pool["target"].astype(int).to_numpy()
    try:
        ari = float(adjusted_rand_score(y_true, cluster_labels))
    except Exception:
        ari = None
    try:
        nmi = float(normalized_mutual_info_score(y_true, cluster_labels))
    except Exception:
        nmi = None

    centroids = np.vstack([
        X_scaled[cluster_labels == cluster_index].mean(axis=0)
        for cluster_index in range(n_clusters)
    ])

    pool_meta = pool.reset_index(drop=True)[["toi", "tid", "tfopwg_disp", "target"]].copy()

    cluster_compositions = {}
    cluster_majority_label = {}
    cluster_population = {}

    for cluster_index in range(n_clusters):
        mask = cluster_labels == cluster_index
        subset = pool_meta.loc[mask]
        cluster_population[str(cluster_index)] = int(mask.sum())
        composition = subset["tfopwg_disp"].fillna("UNKNOWN").value_counts().to_dict()
        cluster_compositions[str(cluster_index)] = {
            str(key): int(value) for key, value in composition.items()
        }
        binary_values = subset["target"].dropna()
        cluster_majority_label[str(cluster_index)] = (
            int(binary_values.mode().iloc[0]) if len(binary_values) else None
        )

    n_neighbors = min(5, len(pool))
    nearest_neighbors = NearestNeighbors(n_neighbors=n_neighbors, metric="euclidean")
    nearest_neighbors.fit(X_scaled)

    clustering = {
        "imputer": imputer,
        "scaler": scaler,
        "centroids": centroids,
        "nn": nearest_neighbors,
        "pool_meta": pool_meta,
        "n_clusters": n_clusters,
        "n_sampled": int(len(pool)),
        "silhouette": silhouette,
        "ari": ari,
        "nmi": nmi,
        "cluster_compositions": cluster_compositions,
        "cluster_majority_label": cluster_majority_label,
        "cluster_population": cluster_population,
    }

    public = {
        "n_clusters": n_clusters,
        "n_sampled": int(len(pool)),
        "silhouette": silhouette,
        "ari": ari,
        "nmi": nmi,
        "cluster_compositions": cluster_compositions,
        "cluster_majority_label": cluster_majority_label,
        "cluster_population": cluster_population,
    }

    return clustering, public


def save_bundle(bundle: dict, metadata: dict) -> None:
    atomic_joblib_dump(bundle, MODEL_PATH)
    atomic_write_text(
        MODEL_METADATA_PATH,
        json.dumps(sanitize_json(metadata), indent=2),
    )


def train_and_build_bundle(toi_clean: pd.DataFrame,
                           ref_clean: pd.DataFrame,
                           training_snapshot: str,
                           progress_cb=None) -> tuple[dict, dict]:
    if progress_cb:
        progress_cb(
            "training",
            "Menyiapkan Random Forest dan validasi silang…",
            68,
            detail="Membuat fitur X, label y, memeriksa jumlah kelas, menyusun fold validasi, lalu melatih 400 decision tree untuk setiap fold.",
            stats={"training_records": int(toi_clean["target"].notna().sum()),
                   "host_groups": int(toi_clean.loc[toi_clean["target"].notna(), "group_id"].nunique()),
                   "trees": 400},
        )
    bundle, metadata = train_model(toi_clean, training_snapshot, progress_cb=progress_cb)

    if progress_cb:
        progress_cb(
            "clustering",
            "Mengelompokkan kandidat berdasarkan kemiripan 15 fitur…",
            92,
            detail="Agglomerative Clustering membentuk dua kelompok setelah median imputation dan standardisasi. Silhouette, ARI, dan NMI dihitung sebagai diagnostik kemiripan, bukan konfirmasi planet.",
            stats={"cluster_samples": int(toi_clean["target"].notna().sum()), "cluster_count": 2},
        )
    clustering, clustering_public = train_clustering(toi_clean)

    bundle["clustering"] = clustering
    bundle["clustering_public"] = clustering_public
    metadata["clustering"] = clustering_public

    reference_summary = {}
    if ref_clean is not None and not ref_clean.empty and "discoverymethod" in ref_clean.columns:
        reference_summary = {
            str(key): int(value)
            for key, value in ref_clean["discoverymethod"]
            .fillna("UNKNOWN")
            .value_counts()
            .head(15)
            .to_dict()
            .items()
        }
    metadata["reference_summary"] = reference_summary

    if progress_cb:
        progress_cb(
            "saving",
            "Menyimpan model, metadata, metrik, dan konfigurasi…",
            97,
            detail="Bundle joblib dan metadata JSON ditulis secara atomik agar model terbaru tidak menggantikan model lama jika proses penyimpanan gagal.",
            stats={"model_version": bundle.get("model_version"), "training_records": bundle.get("n_training_records"),
                   "features": len(bundle.get("feature_columns", [])), "trees": 400},
        )
    save_bundle(bundle, metadata)
    return bundle, metadata


# -----------------------------------------------------------------------------
# Inference
# -----------------------------------------------------------------------------

def predict_one(
    bundle: dict,
    raw_base: dict,
    identifier: str | None = None,
    tic_id: str | None = None,
    confidence_threshold: float = DEFAULT_CONFIDENCE_THRESHOLD,
    persist_report: bool = True,
    source: str = "manual",
    append_to_history: bool = True,
    actual_disposition: str | None = None,
) -> dict:
    if bundle is None or "pipeline" not in bundle:
        raise RuntimeError("No trained model is available. Refresh NASA data and train the model first.")

    threshold = clamp(float(confidence_threshold), 0.50, 0.95)

    input_frame = pd.DataFrame(
        [{column: raw_base.get(column, np.nan) for column in BASE_FEATURES}],
        columns=BASE_FEATURES,
    )
    feature_frame = build_features(input_frame)
    X = feature_frame.reindex(columns=bundle["feature_columns"], fill_value=np.nan).astype(float)

    pipeline = bundle["pipeline"]
    probabilities = pipeline.predict_proba(X)[0]
    classes = list(pipeline.named_steps["clf"].classes_)

    positive_index = classes.index(1) if 1 in classes else None
    negative_index = classes.index(0) if 0 in classes else None
    p_planet = float(probabilities[positive_index]) if positive_index is not None else 0.0
    p_false = float(probabilities[negative_index]) if negative_index is not None else 0.0
    if positive_index is None and negative_index is None:
        raise RuntimeError("The trained model does not expose binary classes 0 and 1.")

    imputer = pipeline.named_steps["imputer"]
    X_transformed = imputer.transform(X)

    tree_votes = [
        int(tree.predict(X_transformed)[0])
        for tree in pipeline.named_steps["clf"].estimators_
    ]
    total_trees = len(tree_votes)
    votes_planet = int(sum(tree_votes))
    votes_false = total_trees - votes_planet
    vote_fraction_planet = votes_planet / total_trees if total_trees else 0.0

    review_reason = None
    prediction = "requires_review"

    if abs(vote_fraction_planet - p_planet) > 0.20:
        prediction = "requires_review"
        review_reason = (
            "Tree-vote fraction and ensemble probability disagree by more than 0.20; "
            "the ensemble is internally inconsistent for this object."
        )
    elif p_planet >= threshold:
        prediction = "planet_like"
    elif p_false >= threshold:
        prediction = "false_positive_like"
    else:
        review_reason = "Neither class probability reached the configured confidence threshold."

    missing_features = [
        column for column in bundle["feature_columns"]
        if pd.isna(X.iloc[0][column])
    ]
    imputed_values = {}
    for column in missing_features:
        if column in list(imputer.feature_names_in_):
            index = list(imputer.feature_names_in_).index(column)
            statistic = imputer.statistics_[index]
            imputed_values[column] = float(statistic) if math.isfinite(float(statistic)) else None
        else:
            imputed_values[column] = None

    hierarchical_analysis = {
        "nearest_cluster": None,
        "cluster_population": None,
        "cluster_label_composition": {},
        "cluster_majority_binary_label": None,
        "consistency_warning": None,
    }
    similar_objects = []

    clustering = bundle.get("clustering")
    if clustering:
        try:
            X_h_imputed = clustering["imputer"].transform(X)
            X_h_scaled = clustering["scaler"].transform(X_h_imputed)
            distances = np.linalg.norm(clustering["centroids"] - X_h_scaled, axis=1)
            nearest_cluster = int(np.argmin(distances))
            cluster_key = str(nearest_cluster)
            majority_label = clustering["cluster_majority_label"].get(cluster_key)

            hierarchical_analysis = {
                "nearest_cluster": nearest_cluster,
                "cluster_population": clustering["cluster_population"].get(cluster_key),
                "cluster_label_composition": clustering["cluster_compositions"].get(cluster_key, {}),
                "cluster_majority_binary_label": majority_label,
                "consistency_warning": None,
            }

            predicted_binary = 1 if prediction == "planet_like" else (0 if prediction == "false_positive_like" else None)
            if predicted_binary is not None and majority_label is not None and predicted_binary != majority_label:
                warning = (
                    "Klaster hierarkis terdekat didominasi oleh kelompok status yang berbeda. "
                    "Ini merupakan peringatan kemiripan, bukan pengganti otomatis atas prediksi Random Forest."
                )
                hierarchical_analysis["consistency_warning"] = warning

            nn_distances, nn_indices = clustering["nn"].kneighbors(
                X_h_scaled,
                n_neighbors=min(5, len(clustering["pool_meta"])),
            )
            for distance, index in zip(nn_distances[0], nn_indices[0]):
                row = clustering["pool_meta"].iloc[int(index)]
                similar_objects.append(
                    {
                        "toi": safe_str(row.get("toi")),
                        "tic_id": safe_int(row.get("tid")),
                        "disposition": safe_str(row.get("tfopwg_disp")) or "UNKNOWN",
                        "binary_label": int(row["target"]) if pd.notna(row.get("target")) else None,
                        "standardized_distance": float(distance),
                    }
                )
        except Exception as exc:
            hierarchical_analysis["consistency_warning"] = f"Hierarchical comparison could not be completed: {exc}"

    physics = compute_physics(raw_base)

    report_id = uuid.uuid4().hex
    object_identifier = identifier or f"UNLABELED-{report_id[:8]}"

    report = {
        "object": {
            "identifier": object_identifier,
            "tic_id": tic_id,
            "analysis_timestamp": utc_now_iso(),
        },
        "model": {
            "name": "RandomForestClassifier",
            "version": bundle.get("model_version"),
            "training_snapshot": bundle.get("training_snapshot"),
            "prediction": prediction,
            "confidence_threshold": threshold,
            "review_reason": review_reason,
            "probability_estimates": {
                "planet_like": p_planet,
                "false_positive_like": p_false,
            },
            "tree_votes": {
                "planet_like": votes_planet,
                "false_positive_like": votes_false,
                "total_trees": total_trees,
            },
            "global_feature_importance": bundle.get("feature_importances", [])[:10],
        },
        "input_measurements": {
            column: {
                "value": float(raw_base[column]) if column in raw_base and math.isfinite(safe_float(raw_base[column])) else None,
                "unit": UNIT_MAP.get(column),
            }
            for column in BASE_FEATURES
        },
        "preprocessing": {
            "missing_features": missing_features,
            "imputation_method": "median",
            "imputed_values": imputed_values,
            "feature_schema": bundle.get("feature_columns", []),
        },
        "physics": physics,
        "hierarchical_analysis": hierarchical_analysis,
        "similar_archived_objects": similar_objects,
        "training_evaluation": {
            "cv_strategy": bundle.get("cv_strategy"),
            "n_training_records": bundle.get("n_training_records"),
            "n_groups": bundle.get("n_groups"),
            "metrics": bundle.get("training_metrics", {}),
            "confusion_matrix": bundle.get("confusion_matrix"),
            "feature_importances": bundle.get("feature_importances", [])[:15],
            "clustering": bundle.get("clustering_public", {}),
        },
        "scientific_limitations": bundle.get("limitations", []),
        "report_id": report_id,
    }

    if persist_report:
        report["download_url"] = save_report_file(report)
    else:
        report["download_url"] = None

    if append_to_history:
        try:
            append_history_rows([build_history_row(report, source, actual_disposition)])
        except Exception as exc:
            app.logger.warning("History append failed: %s", exc)

    return sanitize_json(report)


# -----------------------------------------------------------------------------
# Status construction
# -----------------------------------------------------------------------------


def summarize_feature_statistics(frame: pd.DataFrame | None) -> list[dict]:
    """Return compact descriptive statistics for the feature columns."""
    if frame is None or frame.empty:
        return []
    rows = []
    total = int(len(frame))
    for column in FEATURE_COLUMNS:
        if column not in frame.columns:
            values = pd.Series(dtype=float)
        else:
            values = pd.to_numeric(frame[column], errors="coerce").replace([np.inf, -np.inf], np.nan)
        valid = values.dropna()
        rows.append({
            "feature": column,
            "count": int(valid.size),
            "missing": int(total - valid.size),
            "coverage": float(valid.size / total) if total else 0.0,
            "mean": float(valid.mean()) if not valid.empty else None,
            "median": float(valid.median()) if not valid.empty else None,
            "std": float(valid.std()) if valid.size > 1 else (0.0 if valid.size == 1 else None),
            "min": float(valid.min()) if not valid.empty else None,
            "max": float(valid.max()) if not valid.empty else None,
        })
    return rows


def build_status() -> dict:
    toi_clean = APP_STATE.get("toi_clean")
    ref_clean = APP_STATE.get("ref_clean")
    bundle = APP_STATE.get("bundle")
    manifest = APP_STATE.get("manifest") or {}

    archive = {
        "toi_records": int(len(toi_clean)) if toi_clean is not None else 0,
        "reference_records": int(len(ref_clean)) if ref_clean is not None else 0,
        "toi_snapshot_time": manifest.get("toi", {}).get("timestamp") if isinstance(manifest.get("toi"), dict) else None,
        "reference_snapshot_time": manifest.get("pscomppars", {}).get("timestamp") if isinstance(manifest.get("pscomppars"), dict) else None,
        "last_refresh_attempt": APP_STATE.get("last_refresh_attempt"),
        "last_refresh_success": APP_STATE.get("last_refresh_success"),
        "last_error": APP_STATE.get("last_error"),
        "last_diagnostic": APP_STATE.get("last_diagnostic"),
        "history_count": history_row_count(),
    }

    dataset = {
        "total_records": int(len(toi_clean)) if toi_clean is not None else 0,
        "labeled_records": 0,
        "excluded_records": 0,
        "host_groups": 0,
        "original_disposition_counts": {},
        "binary_training_counts": {"planet_like": 0, "false_positive_like": 0},
        "excluded_counts": {"PC": 0, "APC": 0, "UNKNOWN": 0},
        "n_features": len(FEATURE_COLUMNS),
        "feature_columns": list(FEATURE_COLUMNS),
        "feature_statistics": [],
    }

    if toi_clean is not None and not toi_clean.empty:
        disposition_counts = toi_clean["tfopwg_disp"].fillna("UNKNOWN").value_counts().to_dict()
        dataset["original_disposition_counts"] = {
            str(key): int(value) for key, value in disposition_counts.items()
        }

        target_counts = toi_clean["target"].value_counts(dropna=True)
        dataset["binary_training_counts"] = {
            "planet_like": int(target_counts.get(1, 0)),
            "false_positive_like": int(target_counts.get(0, 0)),
        }
        dataset["labeled_records"] = int(toi_clean["target"].notna().sum())
        dataset["excluded_records"] = int(toi_clean["target"].isna().sum())
        if "group_id" in toi_clean.columns:
            dataset["host_groups"] = int(toi_clean["group_id"].astype(str).nunique())
        dataset["feature_statistics"] = summarize_feature_statistics(toi_clean)

        excluded = toi_clean[toi_clean["target"].isna()]
        excluded_counts = excluded["tfopwg_disp"].fillna("UNKNOWN").value_counts().to_dict()
        dataset["excluded_counts"] = {
            "PC": int(excluded_counts.get("PC", 0)),
            "APC": int(excluded_counts.get("APC", 0)),
            "UNKNOWN": int(excluded_counts.get("UNKNOWN", 0)),
        }

    reference = {"discovery_methods": {}}
    if ref_clean is not None and not ref_clean.empty and "discoverymethod" in ref_clean.columns:
        reference["discovery_methods"] = {
            str(key): int(value)
            for key, value in ref_clean["discoverymethod"]
            .fillna("UNKNOWN")
            .value_counts()
            .head(10)
            .to_dict()
            .items()
        }

    model = {
        "trained": bundle is not None,
        "model_version": bundle.get("model_version") if bundle else None,
        "trained_at": bundle.get("trained_at") if bundle else None,
        "training_snapshot": bundle.get("training_snapshot") if bundle else None,
        "metrics": bundle.get("training_metrics", {}) if bundle else {},
        "confusion_matrix": bundle.get("confusion_matrix") if bundle else None,
        "feature_importances": bundle.get("feature_importances", [])[:15] if bundle else [],
        "cv_strategy": bundle.get("cv_strategy") if bundle else None,
        "n_training_records": bundle.get("n_training_records") if bundle else 0,
        "n_groups": bundle.get("n_groups") if bundle else 0,
        "training_distribution": bundle.get("training_distribution", {}) if bundle else {},
    }

    clustering = bundle.get("clustering_public", {}) if bundle else {}

    return {
        "archive": archive,
        "dataset": dataset,
        "reference": reference,
        "model": model,
        "clustering": clustering,
        "server_time": utc_now_iso(),
    }


# -----------------------------------------------------------------------------
# Flask routes
# -----------------------------------------------------------------------------

@app.route("/")
def index():
    return render_template(
        "index.html",
        og_tags="",
        initial_share_json="null",
    )


@app.route("/share/<share_id>", methods=["GET"])
def shared_planet_view(share_id: str):
    record = find_share_record(share_id)
    if record is None:
        return render_template(
            "index.html",
            og_tags="",
            initial_share_json=safe_embed_json({"not_found": True, "share_id": share_id}),
        )
    return render_template(
        "index.html",
        og_tags=build_og_tags(record),
        initial_share_json=safe_embed_json(record),
    )


@app.route("/api/share", methods=["POST"])
def api_create_share():
    try:
        payload = request.get_json(silent=True) or {}
        record = build_share_record(payload)
        existing_id = sanitize_share_id(safe_str(payload.get("share_id")) or "")
        share_id = existing_id or uuid.uuid4().hex[:10]
        record["share_id"] = share_id

        with SHARES_LOCK:
            shares = load_shares()
            # Keep store tidy (cap at 2000 most recent shared cards)
            if len(shares) >= 2000 and share_id not in shares:
                oldest_key = next(iter(shares))
                shares.pop(oldest_key, None)
            shares[share_id] = record
            save_shares(shares)

        base_url = request.host_url.rstrip("/")
        tic_q = f"?tic={record['tic_id']}" if record.get("tic_id") else ""
        share_path = f"/share/{share_id}{tic_q}"
        return json_response(
            {
                "share_id": share_id,
                "share_path": share_path,
                "share_url": f"{base_url}{share_path}",
                "api_url": f"/api/share/{share_id}",
                "planet": record,
            }
        )
    except Exception as exc:
        app.logger.exception("Share creation failed")
        return json_error(f"Gagal membuat tautan berbagi planet: {exc}", status=500)


@app.route("/api/share/<share_id>", methods=["GET"])
def api_get_share(share_id: str):
    record = find_share_record(share_id)
    if record is None:
        return json_error("Tautan planet tidak ditemukan atau sudah tidak tersedia.", status=404)
    return json_response({"share": record})


@app.route("/api/status", methods=["GET"])
def api_status():
    return json_response(build_status())


@app.route("/api/diagnose", methods=["POST", "GET"])
def api_diagnose():
    diagnostic = diagnose_nasa_connectivity()
    APP_STATE["last_diagnostic"] = diagnostic
    status = 200 if diagnostic.get("ok") else 503
    return json_response(diagnostic, status=status)


@app.route("/api/lookup_tic", methods=["POST"])
def api_lookup_tic():
    try:
        payload = request.get_json(silent=True) or {}
        raw_ids = payload.get("tic_ids")
        if isinstance(raw_ids, str):
            tic_ids = re.split(r"[,\s]+", raw_ids.strip())
        elif isinstance(raw_ids, list):
            tic_ids = [str(x) for x in raw_ids]
        else:
            return json_error("Body must include 'tic_ids' as a list or comma/space-separated string.", status=400)

        tic_ids = [t.strip() for t in tic_ids if t and t.strip()]
        if not tic_ids:
            return json_error("No TIC IDs provided.", status=400)
        if len(tic_ids) > MAX_TIC_LOOKUP:
            return json_error(f"Maximum {MAX_TIC_LOOKUP} TIC IDs per lookup.", status=400)

        result = lookup_tic_ids(tic_ids)
        return json_response(result)
    except Exception as exc:
        app.logger.exception("TIC lookup failed")
        return json_error(f"TIC lookup failed: {exc}", status=500, detail=traceback.format_exc())


@app.route("/api/history", methods=["GET"])
def api_history():
    try:
        try:
            limit = int(request.args.get("limit", 100))
            offset = int(request.args.get("offset", 0))
        except (TypeError, ValueError):
            return json_error("limit and offset must be integers.", status=400)
        limit = max(1, min(limit, 1000))
        offset = max(0, offset)

        df = load_history()
        total = int(len(df))
        if total == 0:
            return json_response({"total": 0, "offset": offset, "limit": limit, "rows": []})

        df = df.iloc[::-1].reset_index(drop=True)
        subset = df.iloc[offset:offset + limit]
        rows = subset.replace({np.nan: None}).to_dict(orient="records")
        return json_response({
            "total": total, "offset": offset, "limit": limit,
            "rows": sanitize_json(rows),
        })
    except Exception as exc:
        app.logger.exception("History fetch failed")
        return json_error(f"History fetch failed: {exc}", status=500)


@app.route("/api/history/download", methods=["GET"])
def api_history_download():
    if not os.path.exists(HISTORY_PATH):
        return json_error("No history yet.", status=404)
    return send_file(
        HISTORY_PATH, as_attachment=True,
        download_name="exoplanet_history.csv",
        mimetype="text/csv",
    )


@app.route("/api/history/clear", methods=["POST"])
def api_history_clear():
    try:
        payload = request.get_json(silent=True) or {}
        if payload.get("confirm") != "yes":
            return json_error(
                "History clear requires confirmation. Send {\"confirm\": \"yes\"} in the request body.",
                status=400,
            )
        with HISTORY_LOCK:
            if os.path.exists(HISTORY_PATH):
                os.remove(HISTORY_PATH)
        return json_response({"message": "History cleared."})
    except Exception as exc:
        app.logger.exception("History clear failed")
        return json_error(f"History clear failed: {exc}", status=500)


@app.route("/api/refresh", methods=["POST"])
def api_refresh():
    if not REFRESH_LOCK.acquire(blocking=False):
        return json_error("A NASA refresh/training operation is already in progress.", status=409)

    with REFRESH_PROGRESS_LOCK:
        REFRESH_PROGRESS.update({
            "active": True, "stage": "toi",
            "message": "Menghubungkan ke NASA Exoplanet Archive dan meminta tabel TOI…",
            "detail": "Aplikasi mengirim query ADQL melalui layanan TAP NASA. Data yang diminta berisi identitas TOI/TIC, status kandidat, periode, durasi dan kedalaman transit, radius, insolasi, suhu, serta parameter bintang.",
            "stats": {}, "events": [], "data_previews": [], "percent": 3,
            "started_at": utc_now_iso(), "finished_at": None,
            "started_clock": time.monotonic(), "elapsed_seconds": 0,
            "error": None, "ok": None,
        })

    APP_STATE["last_refresh_attempt"] = utc_now_iso()
    APP_STATE["last_refresh_success"] = False
    APP_STATE["last_error"] = None

    previous_state = {
        "toi_raw": APP_STATE.get("toi_raw"),
        "ref_raw": APP_STATE.get("ref_raw"),
        "toi_clean": APP_STATE.get("toi_clean"),
        "ref_clean": APP_STATE.get("ref_clean"),
        "bundle": APP_STATE.get("bundle"),
    }

    try:
        set_refresh_progress(
            "toi",
            "Menunggu respons NASA: tabel TOI sedang diunduh…",
            8,
            detail="Permintaan berisi kolom TOI, TIC ID, disposition TFOPWG, periode orbit, durasi transit, kedalaman transit, radius planet, insolasi, suhu kesetimbangan, magnitudo TESS, jarak, suhu efektif, log g, radius bintang, serta waktu pembaruan katalog.",
            stats={"source_table": "toi", "requested_columns": len(TOI_COLUMNS)},
        )
        toi_raw, toi_text = fetch_toi()
        toi_preview_columns = [c for c in ["toi", "tid", "tfopwg_disp", "pl_orbper", "pl_trandurh", "pl_trandep", "pl_rade", "st_teff"] if c in toi_raw.columns]
        toi_live_preview = {
            "title": "Contoh data kandidat TESS (TOI)",
            "total_records": int(len(toi_raw)),
            "columns": toi_preview_columns,
            "rows": sanitize_json(toi_raw.loc[:, toi_preview_columns].head(5).to_dict(orient="records")),
        }
        set_refresh_progress(
            "toi",
            f"Tabel TOI diterima: {len(toi_raw):,} record berhasil diambil.",
            28,
            detail="Respons JSON berhasil dibaca menjadi DataFrame Pandas. Contoh record di bawah adalah baris yang benar-benar diterima dari katalog. Dataset TOI berisi kandidat TESS yang sudah tercatat, bukan seluruh bintang atau seluruh raw light curve TESS.",
            stats={"toi_records_downloaded": int(len(toi_raw)), "toi_columns_received": int(len(toi_raw.columns))},
            data_previews=[toi_live_preview],
        )

        set_refresh_progress(
            "reference",
            "Menunggu respons NASA: tabel planet terkonfirmasi sedang diunduh…",
            33,
            detail="Aplikasi meminta tabel pscomppars sebagai katalog pembanding planet yang sudah dikonfirmasi, termasuk nama planet, host star, periode, semi-major axis, radius, massa, suhu bintang, metode penemuan, tahun penemuan, dan flag kontroversi.",
            stats={"source_table": "pscomppars", "requested_columns": len(REFERENCE_COLUMNS)},
        )
        ref_raw, ref_text = fetch_reference()
        reference_preview_columns = [c for c in ["pl_name", "hostname", "pl_orbper", "pl_rade", "pl_bmasse", "discoverymethod", "disc_year"] if c in ref_raw.columns]
        reference_live_preview = {
            "title": "Contoh katalog planet terkonfirmasi (pscomppars)",
            "total_records": int(len(ref_raw)),
            "columns": reference_preview_columns,
            "rows": sanitize_json(ref_raw.loc[:, reference_preview_columns].head(5).to_dict(orient="records")),
        }
        live_data_previews = [toi_live_preview, reference_live_preview]
        set_refresh_progress(
            "reference",
            f"Katalog pembanding diterima: {len(ref_raw):,} record berhasil diambil.",
            49,
            detail="Data planet terkonfirmasi diterima. Dua tabel kini memiliki pratinjau record nyata di modal proses. Katalog pscomppars dipakai untuk perbandingan katalog dan ringkasan metode penemuan; tidak dicampur sebagai label TOI pada supervised training.",
            stats={"reference_records_downloaded": int(len(ref_raw)), "reference_columns_received": int(len(ref_raw.columns))},
            data_previews=live_data_previews,
        )

        set_refresh_progress(
            "snapshots",
            "Menyimpan data mentah dan snapshot agar dapat ditinjau ulang…",
            54,
            detail="Salinan JSON terstruktur dan respons mentah NASA disimpan ke folder data/. Snapshot membuat proses dapat diaudit dan dapat digunakan kembali jika layanan NASA sementara tidak tersedia.",
        )
        toi_meta = save_snapshot(toi_raw, "toi", toi_text)
        ref_meta = save_snapshot(ref_raw, "pscomppars", ref_text)
        set_refresh_progress(
            "snapshots",
            "Snapshot NASA berhasil disimpan.",
            60,
            detail="Dua snapshot tersedia: tabel TOI untuk kandidat dan tabel pscomppars untuk katalog pembanding.",
            stats={"toi_snapshot_records": int(len(toi_raw)), "reference_snapshot_records": int(len(ref_raw)),
                   "toi_snapshot_kb": round(len(toi_text.encode("utf-8")) / 1024, 1),
                   "reference_snapshot_kb": round(len(ref_text.encode("utf-8")) / 1024, 1)},
        )

        set_refresh_progress(
            "cleaning",
            "Membersihkan data, memetakan label, dan menghitung fitur fisika…",
            63,
            detail="Pandas mengubah kolom numerik, menangani nilai tidak valid, menghapus duplikasi TOI, mengelompokkan host/TIC, memetakan CP/KP menjadi planet-like dan FP/FA menjadi false-positive-like, lalu menghitung empat fitur turunan berbasis transit.",
        )
        toi_clean = clean_toi(toi_raw)
        ref_clean = clean_reference(ref_raw)
        disposition_counts = toi_clean["tfopwg_disp"].fillna("UNKNOWN").value_counts().to_dict()
        set_refresh_progress(
            "cleaning",
            f"Pembersihan selesai: {len(toi_clean):,} TOI diproses, {int(toi_clean['target'].notna().sum()):,} record berlabel siap training.",
            67,
            detail="Record tanpa label biner yang jelas tidak dipaksakan menjadi planet atau false positive. Nilai fitur yang kosong akan ditangani oleh median imputer di dalam pipeline training.",
            stats={"toi_raw_records": int(len(toi_raw)), "toi_clean_records": int(len(toi_clean)),
                   "duplicate_or_removed_records": int(max(0, len(toi_raw) - len(toi_clean))),
                   "labeled_training_records": int(toi_clean["target"].notna().sum()),
                   "unlabeled_or_excluded_records": int(toi_clean["target"].isna().sum()),
                   "planet_like_training_records": int((toi_clean["target"] == 1).sum()),
                   "false_positive_training_records": int((toi_clean["target"] == 0).sum()),
                   "reference_clean_records": int(len(ref_clean)),
                   "disposition_counts": {str(k): int(v) for k, v in disposition_counts.items()}},
        )

        bundle, metadata = train_and_build_bundle(
            toi_clean, ref_clean,
            training_snapshot=toi_meta["timestamp"],
            progress_cb=set_refresh_progress,
        )

        APP_STATE["toi_raw"] = toi_raw
        APP_STATE["ref_raw"] = ref_raw
        APP_STATE["toi_clean"] = toi_clean
        APP_STATE["ref_clean"] = ref_clean
        APP_STATE["bundle"] = bundle
        APP_STATE["last_refresh_success"] = True

        set_refresh_progress(
            "done",
            "Selesai. Dataset, evaluasi, clustering, dan model siap digunakan.",
            100,
            detail="Aplikasi telah menyimpan snapshot NASA, membersihkan data, mengevaluasi model dengan cross-validation, melatih model final, menyusun cluster diagnostik, dan menyimpan bundle model. Tinjau tabel record serta statistik dataset pada halaman Data & Model.",
            stats={"toi_records": int(len(toi_clean)), "reference_records": int(len(ref_clean)),
                   "training_records": int(bundle.get("n_training_records", 0)),
                   "model_version": bundle.get("model_version"), "cv_metrics": bundle.get("training_metrics", {})},
            active=False, ok=True, finished=True,
        )

        return json_response(
            {
                "message": "Data NASA berhasil diperbarui dan model berhasil dilatih.",
                "toi_snapshot": toi_meta,
                "reference_snapshot": ref_meta,
                "data_previews": live_data_previews,
                "status": build_status(),
            }
        )
    except Exception as exc:
        for key, value in previous_state.items():
            APP_STATE[key] = value
        APP_STATE["last_refresh_success"] = False
        APP_STATE["last_error"] = str(exc)
        app.logger.exception("Refresh/training failed")

        set_refresh_progress(
            message=f"Pembaruan belum berhasil: {exc}",
            detail="Proses dihentikan dengan aman. Snapshot dan model sebelumnya dipertahankan jika tersedia. Periksa koneksi NASA atau pesan teknis di bawah ini, lalu coba lagi.",
            active=False, ok=False, error=str(exc), finished=True,
        )
        return json_error(
            f"Pembaruan data NASA atau pelatihan model belum berhasil: {exc}",
            status=500,
            detail=traceback.format_exc(),
        )
    finally:
        REFRESH_LOCK.release()


@app.route("/api/refresh/progress", methods=["GET"])
def api_refresh_progress():
    with REFRESH_PROGRESS_LOCK:
        snapshot = dict(REFRESH_PROGRESS)
        started_clock = snapshot.pop("started_clock", None)
        if snapshot.get("active") and started_clock is not None:
            snapshot["elapsed_seconds"] = round(max(0.0, time.monotonic() - started_clock), 2)
    return json_response(snapshot)


@app.route("/api/predict", methods=["POST"])
def api_predict():
    try:
        payload = request.get_json(silent=True) or {}
        bundle = APP_STATE.get("bundle")
        if bundle is None:
            return json_error(
                "Model belum siap digunakan. Kembali ke Langkah 1, lalu pilih Perbarui data & model untuk mengambil data dan melatih model.",
                status=400,
            )

        raw_base = {}
        for column in BASE_FEATURES:
            raw_base[column] = parse_optional_float(payload.get(column), column)
            if column in POSITIVE_FIELDS and math.isfinite(raw_base[column]) and raw_base[column] <= 0:
                raise ValueError(f"{column} must be positive when supplied.")

        if all(pd.isna(value) for value in raw_base.values()):
            return json_error("Masukkan setidaknya satu parameter pengukuran fisik untuk menjalankan analisis.", status=400)

        threshold = parse_optional_float(
            payload.get("confidence_threshold", DEFAULT_CONFIDENCE_THRESHOLD),
            "confidence_threshold",
        )
        if not math.isfinite(threshold):
            threshold = DEFAULT_CONFIDENCE_THRESHOLD
        threshold = clamp(threshold, 0.50, 0.95)

        identifier = safe_str(payload.get("object_id")) or safe_str(payload.get("identifier"))
        tic_id = safe_str(payload.get("tic_id"))
        actual_disposition = safe_str(payload.get("actual_disposition"))
        source = safe_str(payload.get("source")) or "manual"

        report = predict_one(
            bundle=bundle,
            raw_base=raw_base,
            identifier=identifier,
            tic_id=tic_id,
            confidence_threshold=threshold,
            persist_report=True,
            source=source,
            append_to_history=True,
            actual_disposition=actual_disposition,
        )

        return json_response({"report": report})
    except ValueError as exc:
        return json_error(str(exc), status=400)
    except Exception as exc:
        app.logger.exception("Prediction failed")
        return json_error(f"Prediction failed: {exc}", status=500, detail=traceback.format_exc())


@app.route("/api/predict_csv", methods=["POST"])
def api_predict_csv():
    try:
        bundle = APP_STATE.get("bundle")
        if bundle is None:
            return json_error(
                "Model belum siap digunakan. Perbarui data dan latih model terlebih dahulu melalui tahap Data &amp; model.",
                status=400,
            )

        uploaded = request.files.get("file")
        if uploaded is None:
            return json_error("Berkas CSV belum dipilih atau belum berhasil diunggah.", status=400)

        try:
            frame = pd.read_csv(uploaded)
        except Exception as exc:
            return json_error(f"Could not read CSV: {exc}", status=400)

        if frame.empty:
            return json_error("Berkas CSV tidak berisi baris data.", status=400)

        if len(frame) > MAX_CSV_ROWS:
            return json_error(
                f"Berkas CSV berisi {len(frame)} baris; batas maksimum adalah {MAX_CSV_ROWS:,} baris.",
                status=400,
            )

        frame.columns = [str(column).strip() for column in frame.columns]

        if "sy_dist" in frame.columns and "st_dist" not in frame.columns:
            frame = frame.rename(columns={"sy_dist": "st_dist"})
        if "tic_id" in frame.columns and "tid" not in frame.columns:
            frame = frame.rename(columns={"tic_id": "tid"})
        if "toi_id" in frame.columns and "toi" not in frame.columns:
            frame = frame.rename(columns={"toi_id": "toi"})

        recognized_measurements = set(frame.columns) & set(BASE_FEATURES)
        if not recognized_measurements:
            return json_error(
                "CSV harus memiliki setidaknya satu kolom parameter pengukuran yang dikenali, misalnya pl_orbper atau pl_trandep. "
                "Kolom status katalog tidak wajib dan tidak digunakan untuk prediksi.",
                status=400,
            )

        for column in BASE_FEATURES:
            if column in frame.columns:
                frame[column] = pd.to_numeric(frame[column], errors="coerce")

        for column in POSITIVE_FIELDS:
            if column in frame.columns:
                frame.loc[frame[column] <= 0, column] = np.nan

        threshold = parse_optional_float(
            request.form.get("confidence_threshold", DEFAULT_CONFIDENCE_THRESHOLD),
            "confidence_threshold",
        )
        if not math.isfinite(threshold):
            threshold = DEFAULT_CONFIDENCE_THRESHOLD
        threshold = clamp(threshold, 0.50, 0.95)

        output_rows = []
        history_rows = []
        skipped = 0
        errors = []

        for row_index, row in frame.iterrows():
            raw_base = {column: safe_float(row.get(column, np.nan)) for column in BASE_FEATURES}
            if all(pd.isna(value) for value in raw_base.values()):
                skipped += 1
                continue

            identifier = safe_str(row.get("object_id")) or safe_str(row.get("toi")) or f"row_{row_index}"
            tic_id = safe_str(row.get("tic_id")) or safe_str(row.get("tid"))
            actual_disp = safe_str(row.get("actual_disposition")) or safe_str(row.get("tfopwg_disp"))

            try:
                report = predict_one(
                    bundle=bundle,
                    raw_base=raw_base,
                    identifier=identifier,
                    tic_id=tic_id,
                    confidence_threshold=threshold,
                    persist_report=True,
                    source="csv",
                    append_to_history=False,
                    actual_disposition=actual_disp,
                )
                model = report["model"]
                output_rows.append({
                    "input_row": int(row_index),
                    "identifier": identifier,
                    "tic_id": tic_id,
                    "prediction": model["prediction"],
                    "actual_disposition": actual_disp,
                    "probability_planet_like": model["probability_estimates"]["planet_like"],
                    "probability_false_positive_like": model["probability_estimates"]["false_positive_like"],
                    "tree_votes_planet_like": model["tree_votes"]["planet_like"],
                    "tree_votes_false_positive_like": model["tree_votes"]["false_positive_like"],
                    "total_trees": model["tree_votes"]["total_trees"],
                    "nearest_cluster": report["hierarchical_analysis"]["nearest_cluster"],
                    "consistency_warning": report["hierarchical_analysis"]["consistency_warning"],
                    "review_reason": model.get("review_reason"),
                    "report_id": report["report_id"],
                })
                history_rows.append(build_history_row(report, "csv", actual_disp))
            except Exception as exc:
                errors.append({"row": int(row_index), "error": str(exc)})

        if not output_rows:
            return json_error(
                "Tidak ada baris CSV yang memiliki parameter pengukuran yang cukup untuk dianalisis.",
                status=400,
            )

        try:
            append_history_rows(history_rows)
        except Exception as exc:
            app.logger.warning("Batch history append failed: %s", exc)

        csv_id = uuid.uuid4().hex
        csv_path = os.path.join(REPORT_DIR, f"{csv_id}.csv")
        tmp_path = f"{csv_path}.tmp"
        pd.DataFrame(output_rows).to_csv(tmp_path, index=False)
        os.replace(tmp_path, csv_path)

        prediction_counts = pd.Series([row["prediction"] for row in output_rows]).value_counts().to_dict()
        planet_scores = np.asarray([row["probability_planet_like"] for row in output_rows], dtype=float)
        false_scores = np.asarray([row["probability_false_positive_like"] for row in output_rows], dtype=float)
        tree_support = np.asarray([
            row["tree_votes_planet_like"] / row["total_trees"] if row["total_trees"] else np.nan
            for row in output_rows
        ], dtype=float)

        # Only compare against explicit resolved catalog dispositions. Uncertain model outputs
        # are not silently forced into either binary class for the batch confusion matrix.
        eval_actual = []
        eval_predicted = []
        labeled_rows = 0
        for row in output_rows:
            label = LABEL_MAP.get(str(row.get("actual_disposition") or "").strip().upper())
            if label is None:
                continue
            labeled_rows += 1
            predicted = 1 if row["prediction"] == "planet_like" else (0 if row["prediction"] == "false_positive_like" else None)
            if predicted is not None:
                eval_actual.append(int(label))
                eval_predicted.append(int(predicted))

        batch_evaluation = None
        batch_confusion = None
        if eval_actual:
            batch_confusion = confusion_matrix(eval_actual, eval_predicted, labels=[0, 1]).tolist()
            batch_evaluation = {
                "evaluated_records": int(len(eval_actual)),
                "catalog_labeled_records": int(labeled_rows),
                "uncertain_predictions_excluded": int(labeled_rows - len(eval_actual)),
                "accuracy": float(accuracy_score(eval_actual, eval_predicted)),
                "balanced_accuracy": float(balanced_accuracy_score(eval_actual, eval_predicted)),
                "precision": float(precision_score(eval_actual, eval_predicted, zero_division=0)),
                "recall": float(recall_score(eval_actual, eval_predicted, zero_division=0)),
                "macro_f1": float(f1_score(eval_actual, eval_predicted, average="macro", zero_division=0)),
            }

        batch_summary = {
            "total_input_rows": int(len(frame)),
            "processed_rows": int(len(output_rows)),
            "skipped_rows": int(skipped),
            "error_rows": int(len(errors)),
            "prediction_counts": {str(k): int(v) for k, v in prediction_counts.items()},
            "planet_score_mean": float(np.mean(planet_scores)) if len(planet_scores) else None,
            "planet_score_median": float(np.median(planet_scores)) if len(planet_scores) else None,
            "planet_score_min": float(np.min(planet_scores)) if len(planet_scores) else None,
            "planet_score_max": float(np.max(planet_scores)) if len(planet_scores) else None,
            "false_positive_score_mean": float(np.mean(false_scores)) if len(false_scores) else None,
            "tree_planet_vote_mean": float(np.nanmean(tree_support)) if np.isfinite(tree_support).any() else None,
            "catalog_labeled_rows": int(labeled_rows),
            "confusion_matrix": batch_confusion,
            "evaluation": batch_evaluation,
            "evaluation_note": (
                "Confusion matrix dihitung hanya untuk baris dengan actual_disposition CP/KP/FP/FA dan keluaran model yang tegas."
                if batch_evaluation else
                "CSV belum menyediakan label pembanding CP/KP/FP/FA yang cukup, atau semua hasil berstatus Perlu Ditinjau. Matriks evaluasi batch belum dapat dihitung; distribusi prediksi dan skor tetap tersedia."
            ),
        }

        return json_response(
            {
                "n_rows": int(len(frame)),
                "n_processed": len(output_rows),
                "n_skipped": skipped,
                "n_errors": len(errors),
                "preview": output_rows[:100],
                "batch_summary": batch_summary,
                "errors": errors[:20],
                "download_url": f"/api/download-csv?csv_id={csv_id}",
            }
        )
    except Exception as exc:
        app.logger.exception("CSV prediction failed")
        return json_error(f"CSV prediction failed: {exc}", status=500, detail=traceback.format_exc())


@app.route("/api/dataset/preview", methods=["GET"])
def api_dataset_preview():
    """Return a small, explicit preview of the exact datasets currently held by the app."""
    kind = (request.args.get("kind") or "toi").strip().lower()
    limit = safe_int(request.args.get("limit", 20)) or 20
    limit = int(clamp(limit, 5, 50))

    if kind in {"toi", "raw_toi"}:
        frame = APP_STATE.get("toi_raw")
        kind = "toi"
        title = "NASA Exoplanet Archive · TESS Objects of Interest"
        source = f"{TAP_URL} · tabel toi"
        columns = [column for column in TOI_COLUMNS if frame is not None and column in frame.columns]
        note = "Record kandidat TOI sebagaimana diterima dari katalog NASA sebelum pembersihan dan feature engineering."
        timestamp = (APP_STATE.get("manifest") or {}).get("toi", {}).get("timestamp")
    elif kind in {"confirmed", "reference", "pscomppars"}:
        frame = APP_STATE.get("ref_raw")
        kind = "confirmed"
        title = "NASA Exoplanet Archive · Confirmed Planets"
        source = f"{TAP_URL} · tabel pscomppars"
        columns = [column for column in REFERENCE_COLUMNS if frame is not None and column in frame.columns]
        note = "Record katalog planet yang sudah dikonfirmasi; digunakan sebagai pembanding katalog, bukan label tambahan untuk training TOI."
        timestamp = (APP_STATE.get("manifest") or {}).get("pscomppars", {}).get("timestamp")
    elif kind in {"processed", "clean", "features"}:
        frame = APP_STATE.get("toi_clean")
        kind = "processed"
        title = "Dataset TOI · Setelah cleaning dan feature engineering"
        source = "Transformasi lokal Pandas dari snapshot tabel toi"
        preferred = ["toi", "tid", "tfopwg_disp", "target", "group_id"] + FEATURE_COLUMNS
        columns = [column for column in preferred if frame is not None and column in frame.columns]
        note = "Record yang telah dibersihkan. Kolom target hanya terisi untuk CP/KP (planet-like) dan FP/FA (false-positive-like); empat kolom terakhir fitur turunan berasal dari perhitungan fisika transit."
        timestamp = (APP_STATE.get("manifest") or {}).get("toi", {}).get("timestamp")
    else:
        return json_error("Jenis dataset tidak dikenal. Gunakan toi, confirmed, atau processed.", status=400)

    if frame is None or frame.empty:
        return json_response({"kind": kind, "title": title, "source": source, "timestamp": timestamp,
                              "total_records": 0, "shown_records": 0, "columns": [], "rows": [],
                              "note": "Data belum tersedia. Ambil data NASA terlebih dahulu."})

    selected = frame.loc[:, columns].head(limit).copy() if columns else frame.head(limit).copy()
    rows = selected.replace({np.nan: None}).to_dict(orient="records")
    return json_response({
        "kind": kind, "title": title, "source": source, "timestamp": timestamp,
        "total_records": int(len(frame)), "shown_records": int(len(selected)),
        "columns": columns, "rows": rows, "note": note,
    })


@app.route("/api/dataset/download", methods=["GET"])
def api_dataset_download():
    """Download the complete active snapshot or processed TOI table as CSV."""
    kind = (request.args.get("kind") or "toi").strip().lower()
    if kind in {"toi", "raw_toi"}:
        frame = APP_STATE.get("toi_raw")
        filename = "nasa_toi_snapshot.csv"
    elif kind in {"confirmed", "reference", "pscomppars"}:
        frame = APP_STATE.get("ref_raw")
        filename = "nasa_confirmed_planets_snapshot.csv"
    elif kind in {"processed", "clean", "features"}:
        frame = APP_STATE.get("toi_clean")
        filename = "nasa_toi_processed_features.csv"
    else:
        return json_error("Jenis dataset tidak dikenal. Gunakan toi, confirmed, atau processed.", status=400)

    if frame is None or frame.empty:
        return json_error("Dataset belum tersedia. Ambil data NASA terlebih dahulu.", status=404)

    output = io.StringIO()
    frame.to_csv(output, index=False)
    payload = io.BytesIO(output.getvalue().encode("utf-8-sig"))
    payload.seek(0)
    return send_file(payload, as_attachment=True, download_name=filename, mimetype="text/csv; charset=utf-8")


@app.route("/api/model-report", methods=["GET"])
def api_model_report():
    bundle = APP_STATE.get("bundle")
    if bundle is None:
        return json_error("No trained model report is available.", status=404)

    metadata = read_json_file(MODEL_METADATA_PATH, default=None)
    if metadata is None:
        metadata = {
            "model_version": bundle.get("model_version"),
            "trained_at": bundle.get("trained_at"),
            "training_snapshot": bundle.get("training_snapshot"),
            "n_training_records": bundle.get("n_training_records"),
            "n_groups": bundle.get("n_groups"),
            "cv_strategy": bundle.get("cv_strategy"),
            "metrics": bundle.get("training_metrics"),
            "confusion_matrix": bundle.get("confusion_matrix"),
            "feature_importances": bundle.get("feature_importances"),
            "training_distribution": bundle.get("training_distribution"),
            "clustering": bundle.get("clustering_public"),
            "limitations": bundle.get("limitations"),
        }

    return json_response({"metadata": metadata})


def safe_report_path(report_id: str) -> str | None:
    if not re.fullmatch(r"[0-9a-f]{32}", report_id or ""):
        return None
    path = os.path.join(REPORT_DIR, f"{report_id}.json")
    return path if os.path.exists(path) else None


def safe_csv_path(csv_id: str) -> str | None:
    if not re.fullmatch(r"[0-9a-f]{32}", csv_id or ""):
        return None
    path = os.path.join(REPORT_DIR, f"{csv_id}.csv")
    return path if os.path.exists(path) else None


@app.route("/api/download-report", methods=["GET"])
def api_download_report():
    report_id = request.args.get("report_id", "")
    path = safe_report_path(report_id)
    if path is None:
        return json_error("Report not found or invalid report ID.", status=404)
    return send_file(
        path,
        as_attachment=True,
        download_name=f"exoplanet_report_{report_id}.json",
        mimetype="application/json",
    )


@app.route("/api/download-csv", methods=["GET"])
def api_download_csv():
    csv_id = request.args.get("csv_id", "")
    path = safe_csv_path(csv_id)
    if path is None:
        return json_error("CSV result not found or invalid CSV ID.", status=404)
    return send_file(
        path,
        as_attachment=True,
        download_name=f"exoplanet_predictions_{csv_id}.csv",
        mimetype="text/csv",
    )


@app.errorhandler(413)
def too_large(_error):
    return json_error("Uploaded file is too large. The maximum is 16 MB.", status=413)


# -----------------------------------------------------------------------------
# Initialization
# -----------------------------------------------------------------------------

def initialize() -> None:
    ensure_dirs()

    try:
        APP_STATE["manifest"] = load_manifest()
    except Exception as exc:
        APP_STATE["last_error"] = f"Could not load snapshot manifest: {exc}"

    try:
        toi_snapshot = load_snapshot("toi")
        if toi_snapshot is not None:
            APP_STATE["toi_raw"] = toi_snapshot
            APP_STATE["toi_clean"] = clean_toi(toi_snapshot)
    except Exception as exc:
        APP_STATE["last_error"] = f"Could not load cached TOI snapshot: {exc}"

    try:
        reference_snapshot = load_snapshot("pscomppars")
        if reference_snapshot is not None:
            APP_STATE["ref_raw"] = reference_snapshot
            APP_STATE["ref_clean"] = clean_reference(reference_snapshot)
    except Exception as exc:
        APP_STATE["last_error"] = f"Could not load cached reference snapshot: {exc}"

    try:
        if os.path.exists(MODEL_PATH):
            bundle = joblib.load(MODEL_PATH)
            if isinstance(bundle, dict) and bundle.get("feature_columns") == FEATURE_COLUMNS:
                APP_STATE["bundle"] = bundle
            else:
                APP_STATE["last_error"] = (
                    "A stored model exists but its feature schema is incompatible with the current "
                    "application code. Retrain the model."
                )
    except Exception as exc:
        APP_STATE["last_error"] = f"Could not load stored model: {exc}"


# -----------------------------------------------------------------------------
# Frontend assets are maintained separately:
#   templates/index.html
#   static/css/app.css
#   static/js/app.js
# -----------------------------------------------------------------------------

# WSGI platforms (including Vercel) import this module instead of executing it as a script.
initialize()

if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "5000"))
    local_url = f"http://127.0.0.1:{port}"

    # Local development mode opens the default browser. WSGI/cloud deployments
    # import the top-level Flask app and never execute this block.
    if not IS_VERCEL and os.environ.get("AUTO_OPEN_BROWSER", "1").strip().lower() not in {"0", "false", "no", "off"}:
        threading.Timer(1.2, lambda: webbrowser.open(local_url, new=2)).start()

    app.run(host=host, port=port, debug=False, use_reloader=False)
