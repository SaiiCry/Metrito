"""
Controladores y API REST para el Sistema de Metro y Transporte (SMyT).
Expone toda la topología, geometría, infraestructura y estado operativo en JSON,
y permite editar en tiempo real líneas, estaciones, horarios, frecuencias,
trazados cartográficos, polígonos de la ciudad y alertas del PCCO.
"""

from datetime import timedelta
import json
import math
import random
import re
import time
import urllib.request
import uuid
from django.db import models, transaction
from django.http import HttpResponse, JsonResponse
from django.shortcuts import render, get_object_or_404
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods

ALLOWED_ICON_TAGS = {
    "aeropuerto",
    "parque",
    "terminal",
    "centro_modal",
    "zona_cultural",
    "escuela",
}

VALID_STATION_STATUSES = {
    "operational",
    "construction",
    "closed_permanent",
    "expansion_planned",
}

VALID_CORRIDOR_STATUSES = {
    "operational",
    "construction",
}


def _normalize_hex_color(raw_color):
    """Valida y normaliza un color hexadecimal a formato #RRGGBB en mayúsculas, o None si es inválido."""
    if raw_color is None:
        return None
    s = str(raw_color).strip()
    if not s:
        return None
    if not s.startswith("#"):
        s = f"#{s}"
    if re.fullmatch(r"#[0-9a-fA-F]{3}", s):
        s = "#" + "".join(ch * 2 for ch in s[1:])
    if not re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return None
    return s.upper()


def _contrast_text_color(hex_color):
    """Calcula el color de texto (#0F172A o #FFFFFF) con mejor contraste sobre el fondo hexadecimal."""
    norm = _normalize_hex_color(hex_color)
    if not norm:
        return "#FFFFFF"
    r = int(norm[1:3], 16)
    g = int(norm[3:5], 16)
    b = int(norm[5:7], 16)
    luminance = 0.299 * r + 0.587 * g + 0.114 * b
    return "#0F172A" if luminance > 165 else "#FFFFFF"


def compute_corridor_snapped_waypoints(p1, p2, mode="octilinear"):
    """
    Calcula los vértices intermedios para autoalinear un pasillo de correspondencia entre p1 y p2
    en ángulos rectos/diagonales exactos (0°/45°/90° en 'octilinear', o 90°/180° en 'orthogonal').
    """
    x1, y1 = float(p1[0]), float(p1[1])
    x2, y2 = float(p2[0]), float(p2[1])
    dx = x2 - x1
    dy = y2 - y1
    adx = abs(dx)
    ady = abs(dy)
    norm_mode = str(mode or "octilinear").strip().lower()

    if ady < 1.0 or adx < 1.0:
        return []
    if norm_mode != "orthogonal" and abs(adx - ady) < 1.0:
        return []

    sx = 1.0 if dx >= 0 else -1.0
    sy = 1.0 if dy >= 0 else -1.0

    if norm_mode == "orthogonal":
        if adx >= ady:
            return [[round(x2, 1), round(y1, 1)]]
        return [[round(x1, 1), round(y2, 1)]]

    if adx >= ady:
        return [[round(x2 - sx * ady, 1), round(y1, 1)]]
    return [[round(x1, 1), round(y2 - sy * adx, 1)]]


def _polyline_length_px(pts):
    """Suma las longitudes euclidianas consecutivas de una polilínea."""
    if not pts or len(pts) < 2:
        return 0.0
    total = 0.0
    for i in range(len(pts) - 1):
        total += math.hypot(float(pts[i + 1][0]) - float(pts[i][0]), float(pts[i + 1][1]) - float(pts[i][1]))
    return total


def _sanitize_corridor_waypoints(raw_wps):
    """Normaliza una lista de waypoints [[x, y], ...] redondeados a 1 decimal."""
    clean = []
    if not isinstance(raw_wps, list):
        return clean
    for pt in raw_wps:
        if isinstance(pt, (list, tuple)) and len(pt) >= 2:
            try:
                x_val = round(float(pt[0]), 1)
                y_val = round(float(pt[1]), 1)
                if not math.isnan(x_val) and not math.isnan(y_val):
                    clean.append([x_val, y_val])
            except (ValueError, TypeError):
                continue
    return clean

from .models import CityOutline, TransitLine, Station, LineStation, OperationalAlert, UserNetworkEditLayer
from .ridership import calculate_line_ridership, get_network_ridership_summary
from .seed import (
    ESCALA_SVG_POR_KM,
    KM_POR_GRADO_LAT,
    KM_POR_GRADO_LON,
    LAT_ORIGEN,
    LON_ORIGEN,
    ORIGEN_SVG_X,
    ORIGEN_SVG_Y,
    RUTA_LOGO_SVG,
    RUTA_RED_SVG,
    apply_user_network_layer,
    cargar_fuente_cartografica,
    export_user_network_layer,
    get_cached_transfer_corridors,
    set_cached_transfer_corridors,
    seed_database,
    xy_to_latlng,
)


def index_view(request):
    """Renderiza la aplicación principal del Centro de Control y Mapa Interactivo SMyT."""
    seed_database(force_reset=False)
    return render(request, "network/index.html")


def _alert_auto_resolve_seconds(severity, category):
    """Duración por defecto antes de auto-resolver una alerta operativa."""
    if str(category or "").lower() == "weather":
        return None
    sev = str(severity or "warning").lower()
    if sev == "critical":
        return 90
    if sev == "info":
        return 45
    return 65


def _auto_resolve_expired_alerts(max_age_seconds=180):
    """Marca como resueltas las alertas operativas activas cuyo tiempo máximo haya expirado."""
    cutoff = timezone.now() - timedelta(seconds=max_age_seconds)
    OperationalAlert.objects.filter(
        is_active=True,
        created_at__lt=cutoff,
    ).exclude(category="weather").update(
        is_active=False,
        severity="resolved",
        resolved_at=timezone.now(),
    )


@require_http_methods(["GET"])
def api_network_data(request):
    """
    Devuelve la estructura completa de la red separada de la lógica de visualización:
    - Polígonos geográficos editables de la ciudad ficticia (city_outlines)
    - Catálogo de las 34 líneas con frecuencias, velocidades, estados y criterios geométricos (lines)
    - Nodos de estación con ingeniería civil, arquitectura y coordenadas esquemáticas/geográficas (stations)
    - Secuencia topológica de tramos por línea y ramal (line_stations)
    - Alertas activas e historial reciente del Centro de Control Operativo (alerts)
    - Indicadores clave de desempeño de la red (kpis)
    """
    seed_database(force_reset=False)

    outlines = [
        {
            "id": o.id,
            "code": o.code,
            "name": o.name,
            "zone_type": o.zone_type,
            "zone_type_label": o.get_zone_type_display(),
            "color": o.color,
            "opacity": o.opacity,
            "elevation_m": o.elevation_m,
            "polygon_points": o.polygon_points,
        }
        for o in CityOutline.objects.all()
    ]

    lines_qs = list(TransitLine.objects.prefetch_related("line_stations__station", "alerts").all())
    line_a_obj = next((l for l in lines_qs if l.code == "A"), None)
    if line_a_obj is not None and not (isinstance(line_a_obj.custom_geometry, dict) and line_a_obj.custom_geometry.get("line_a_rectified_interior_v3") is True):
        try:
            from .circular_layout import ensure_line_a_circular_in_db
            ensure_line_a_circular_in_db(persist=True)
            lines_qs = list(TransitLine.objects.prefetch_related("line_stations__station", "alerts").all())
        except Exception:
            pass

    ridership_summary = get_network_ridership_summary(lines_qs)
    stations_qs = Station.objects.all()

    # Mapear qué líneas sirven a cada estación física y el estado de segmento por línea
    station_served_lines = {}
    station_line_statuses = {}
    for ls in LineStation.objects.select_related("line").all():
        sid = ls.station_id
        if sid not in station_served_lines:
            station_served_lines[sid] = []
        if sid not in station_line_statuses:
            station_line_statuses[sid] = {}
        code = ls.line.code
        if code not in station_served_lines[sid]:
            station_served_lines[sid].append(code)
        station_line_statuses[sid][code] = ls.segment_status

    stations_dict = {}
    for s in stations_qs:
        stations_dict[s.id] = {
            "id": s.id,
            "code": s.code,
            "name": s.name,
            "x": s.x,
            "y": s.y,
            "lat": s.lat,
            "lng": s.lng,
            "infrastructure_type": s.infrastructure_type,
            "infrastructure_label": s.get_infrastructure_type_display(),
            "operational_status": s.operational_status,
            "status_label": s.get_operational_status_display(),
            "depth_meters": s.depth_meters,
            "platform_type": s.platform_type,
            "platform_label": s.get_platform_type_display(),
            "platform_count": s.platform_count,
            "has_psd": s.has_psd,
            "ventilation_system": s.ventilation_system,
            "emergency_exits": s.emergency_exits,
            "drainage_and_accessibility": s.Drainage_and_accessibility,
            "is_transfer": s.is_transfer,
            "is_terminal": s.is_terminal,
            "has_depot": s.has_depot,
            "depot_details": s.depot_details,
            "is_premium_stop": s.is_premium_stop,
            "icon_tags": [t for t in (s.icon_tags or []) if t in ALLOWED_ICON_TAGS],
            "terminal_lines": s.terminal_lines if isinstance(s.terminal_lines, list) else [],
            "lines": station_served_lines.get(s.id, []),
            "line_statuses": station_line_statuses.get(s.id, {}),
            "custom_color": s.custom_color or "",
            "is_user_created": s.is_user_created,
            "is_custom_modified": s.is_custom_modified,
        }

    lines_list = []
    metro_stations_sum = 0
    brt_stations_sum = 0
    total_metro_km = 0.0
    total_brt_km = 0.0

    for line in lines_qs:
        active_alerts = [a for a in line.alerts.all() if a.is_active]
        speed_factor = min([a.speed_factor for a in active_alerts], default=1.0)
        extra_delay = sum([a.delay_seconds for a in active_alerts])

        ls_items = []
        for ls in line.line_stations.all():
            st_info = stations_dict.get(ls.station_id)
            ls_items.append(
                {
                    "id": ls.id,
                    "sequence": ls.sequence,
                    "branch": ls.branch,
                    "station_id": ls.station_id,
                    "station_name": st_info["name"] if st_info else "",
                    "x": st_info["x"] if st_info else 6000.0,
                    "y": st_info["y"] if st_info else 2000.0,
                    "lat": st_info["lat"] if st_info else 19.4326,
                    "lng": st_info["lng"] if st_info else -99.1332,
                    "is_premium_stop": st_info["is_premium_stop"] if st_info else False,
                    "segment_infrastructure": ls.segment_infrastructure,
                    "segment_status": ls.segment_status,
                    "depth_meters": ls.depth_meters,
                    "chainage_km": ls.chainage_km,
                    "curve_radius_m": ls.curve_radius_m,
                    "superelevation_deg": ls.superelevation_deg,
                    "tangent_length_m": ls.tangent_length_m,
                    "correspondences_text": ls.correspondences_text,
                    "notes": ls.notes,
                    "waypoints": ls.waypoints,
                }
            )

        if line.network_type == "metro":
            metro_stations_sum += line.declared_stations_count
            total_metro_km += line.length_km
        else:
            brt_stations_sum += line.declared_stations_count
            total_brt_km += line.length_km

        lines_list.append(
            {
                "id": line.id,
                "code": line.code,
                "name": line.name,
                "route_title": line.route_title,
                "direction_axis": line.direction_axis,
                "network_type": line.network_type,
                "network_type_label": line.get_network_type_display(),
                "line_subtype": line.line_subtype,
                "line_subtype_label": line.get_line_subtype_display(),
                "color": line.color,
                "text_color": line.text_color,
                "length_km": line.length_km,
                "total_track_km": line.total_track_km,
                "declared_stations_count": line.declared_stations_count,
                "operational_stations_count": line.operational_stations_count,
                "status": line.status,
                "status_label": line.get_status_display(),
                "status_note": line.status_note,
                "frequency_seconds": line.frequency_seconds,
                "premium_frequency_seconds": line.premium_frequency_seconds,
                "max_speed_kmh": line.max_speed_kmh,
                "premium_speed_kmh": line.premium_speed_kmh,
                "first_train_time": line.first_train_time,
                "last_train_time": line.last_train_time,
                "rolling_stock": line.rolling_stock,
                "traction_type": line.traction_type,
                "annual_ridership_millions": line.annual_ridership_millions,
                "projected_annual_ridership_35m": ridership_summary["by_line"].get(line.code, {}).get("projected_annual_ridership_millions"),
                "real_vs_projected_ratio_35m": ridership_summary["by_line"].get(line.code, {}).get("real_vs_projected_ratio"),
                "daily_passengers_weekday_35m": ridership_summary["by_line"].get(line.code, {}).get("daily_passengers_weekday"),
                "passengers_per_km_annual": ridership_summary["by_line"].get(line.code, {}).get("passengers_per_km_millions"),
                "zone_role": ridership_summary["by_line"].get(line.code, {}).get("zone_role"),
                "trip_profile": ridership_summary["by_line"].get(line.code, {}).get("trip_profile"),
                "spatial_counts": ridership_summary["by_line"].get(line.code, {}).get("spatial_counts"),
                "unit_capacity": ridership_summary["by_line"].get(line.code, {}).get("unit_capacity"),
                "peak_hour_pphpd": ridership_summary["by_line"].get(line.code, {}).get("peak_hour_pphpd"),
                "hourly_capacity_pphpd": ridership_summary["by_line"].get(line.code, {}).get("hourly_capacity_pphpd"),
                "peak_occupancy_pct": ridership_summary["by_line"].get(line.code, {}).get("peak_occupancy_pct"),
                "recommended_extra_trains": ridership_summary["by_line"].get(line.code, {}).get("recommended_extra_trains"),
                "dir_split": ridership_summary["by_line"].get(line.code, {}).get("dir_split"),
                "latent_annual_ridership_millions": ridership_summary["by_line"].get(line.code, {}).get("latent_annual_ridership_millions"),
                "current_occupancy_pct": line.current_occupancy_pct,
                "min_curve_radius_m": line.min_curve_radius_m,
                "superelevation_mm": line.superelevation_mm,
                "min_tangent_between_curves_m": line.min_tangent_between_curves_m,
                "min_curve_length_m": line.min_curve_length_m,
                "depots_info": line.depots_info,
                "is_circular": line.is_circular,
                "custom_geometry": line.custom_geometry,
                "is_user_created": line.is_user_created,
                "is_custom_modified": line.is_custom_modified,
                "effective_speed_factor": speed_factor,
                "extra_delay_seconds": extra_delay,
                "active_alerts_count": len(active_alerts),
                "stops": ls_items,
            }
        )

    alerts_qs = list(OperationalAlert.objects.select_related("line", "station").all()[:40])
    cutoff = timezone.now() - timedelta(seconds=180)
    expired_alerts = [
        a for a in alerts_qs
        if a.is_active and a.category != "weather" and a.created_at and a.created_at < cutoff
    ]
    if expired_alerts:
        expired_ids = [a.id for a in expired_alerts]
        now_ts = timezone.now()
        OperationalAlert.objects.filter(id__in=expired_ids).update(
            is_active=False,
            severity="resolved",
            resolved_at=now_ts,
        )
        expired_id_set = set(expired_ids)
        affected_line_ids = {a.line_id for a in expired_alerts if a.line_id}
        for a in alerts_qs:
            if a.id in expired_id_set:
                a.is_active = False
                a.severity = "resolved"
        if affected_line_ids:
            for line_item in lines_list:
                if line_item["id"] in affected_line_ids:
                    line_active = [a for a in alerts_qs if a.is_active and a.line_id == line_item["id"]]
                    line_item["effective_speed_factor"] = min([a.speed_factor for a in line_active], default=1.0)
                    line_item["extra_delay_seconds"] = sum(a.delay_seconds for a in line_active)
                    line_item["active_alerts_count"] = len(line_active)

    alerts_list = [
        {
            "id": a.id,
            "title": a.title,
            "description": a.description,
            "severity": a.severity,
            "severity_label": a.get_severity_display(),
            "category": a.category,
            "category_label": a.get_category_display(),
            "line_id": a.line_id,
            "line_code": a.line.code if a.line else None,
            "line_color": a.line.color if a.line else "#64748b",
            "station_id": a.station_id,
            "station_name": a.station.name if a.station else None,
            "speed_factor": a.speed_factor,
            "delay_seconds": a.delay_seconds,
            "is_active": a.is_active,
            "auto_resolve_seconds": _alert_auto_resolve_seconds(a.severity, a.category),
            "created_at": timezone.localtime(a.created_at).strftime("%H:%M:%S") if a.created_at else timezone.localtime().strftime("%H:%M:%S"),
        }
        for a in alerts_qs
    ]

    transfer_corridors_list = [
        {**c, "status": c.get("status") or "operational"}
        for c in get_cached_transfer_corridors()
    ]

    return JsonResponse(
        {
            "city_outlines": outlines,
            "lines": lines_list,
            "stations": list(stations_dict.values()),
            "alerts": alerts_list,
            "transfer_corridors": transfer_corridors_list,
            "kpis": {
                "total_lines": len(lines_list),
                "metro_lines_count": sum(1 for l in lines_list if l["network_type"] == "metro"),
                "brt_lines_count": sum(1 for l in lines_list if l["network_type"] == "bus_articulado"),
                "metro_stations_total": metro_stations_sum,
                "brt_stations_total": brt_stations_sum,
                "unique_physical_nodes": len(stations_dict),
                "metro_length_km": round(total_metro_km, 2),
                "brt_length_km": round(total_brt_km, 2),
                "active_alerts": sum(1 for a in alerts_list if a["is_active"]),
                "annual_ridership_total_millions": ridership_summary["total_annual_ridership_real_millions"],
                "projected_annual_demand_35m_millions": ridership_summary["total_annual_demand_projected_millions"],
                "metro_annual_ridership_millions": ridership_summary["metro_annual_millions"],
                "brt_annual_ridership_millions": ridership_summary["brt_annual_millions"],
                "annual_trips_per_capita_35m": ridership_summary["annual_trips_per_capita"],
            },
            "ridership_analytics_35m": ridership_summary,
        }
    )


@csrf_exempt
@require_http_methods(["POST"])
def api_update_line(request, line_code):
    """Actualiza los datos operativos, estéticos o geométricos de una línea y los persiste en SQLite."""
    line = get_object_or_404(TransitLine, code=line_code)
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    if "name" in payload and payload["name"] is not None:
        clean_name = str(payload["name"]).strip()
        if not clean_name:
            return JsonResponse({"error": "El nombre de la línea no puede quedar vacío."}, status=400)
        payload["name"] = clean_name

    if "color" in payload and payload["color"] is not None:
        norm_color = _normalize_hex_color(payload["color"])
        if not norm_color:
            return JsonResponse({"error": "Color hexadecimal inválido. Usa formato #RRGGBB."}, status=400)
        payload["color"] = norm_color
        if not payload.get("text_color"):
            payload["text_color"] = _contrast_text_color(norm_color)

    editable_str = [
        "name", "route_title", "direction_axis", "network_type", "line_subtype",
        "color", "text_color", "status", "status_note", "first_train_time",
        "last_train_time", "rolling_stock", "traction_type", "depots_info"
    ]
    editable_float = [
        "length_km", "total_track_km", "max_speed_kmh", "premium_speed_kmh",
        "annual_ridership_millions", "min_curve_radius_m", "superelevation_mm",
        "min_tangent_between_curves_m", "min_curve_length_m"
    ]
    editable_int = [
        "declared_stations_count", "operational_stations_count",
        "frequency_seconds", "premium_frequency_seconds", "current_occupancy_pct"
    ]
    nullable_fields = {"premium_frequency_seconds", "premium_speed_kmh"}

    for field in editable_str:
        if field in payload and payload[field] is not None:
            setattr(line, field, str(payload[field]))

    for field in editable_float:
        if field in payload:
            val = payload[field]
            if val in (None, ""):
                if field in nullable_fields:
                    setattr(line, field, None)
            else:
                try:
                    num = float(val)
                    if not math.isnan(num) and not math.isinf(num):
                        setattr(line, field, num)
                except (ValueError, TypeError):
                    pass

    for field in editable_int:
        if field in payload:
            val = payload[field]
            if val in (None, ""):
                if field in nullable_fields:
                    setattr(line, field, None)
            else:
                try:
                    num = float(val)
                    if not math.isnan(num) and not math.isinf(num):
                        setattr(line, field, int(round(num)))
                except (ValueError, TypeError):
                    pass

    if "custom_geometry" in payload and isinstance(payload["custom_geometry"], dict):
        line.custom_geometry = payload["custom_geometry"]

    line.is_custom_modified = True
    line.save()
    export_user_network_layer()
    return JsonResponse({
        "ok": True,
        "line_code": line.code,
        "line": {
            "code": line.code,
            "name": line.name,
            "route_title": line.route_title,
            "color": line.color,
            "text_color": line.text_color,
            "network_type": line.network_type,
            "status": line.status,
            "custom_geometry": line.custom_geometry,
        },
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_update_station(request, station_id):
    """
    Actualiza nombre, posición cartográfica (x, y / lat, lng), tipo de infraestructura,
    estado operativo y arquitectura de una estación. Si cambia el tipo de infraestructura
    o estado en una línea específica, también sincroniza los registros LineStation.
    """
    station = get_object_or_404(Station, id=station_id)
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    if "name" in payload and payload["name"]:
        station.name = str(payload["name"]).strip()

    coords_changed = False
    if "x" in payload and payload["x"] is not None:
        station.x = round(float(payload["x"]), 1)
        coords_changed = True
    if "y" in payload and payload["y"] is not None:
        station.y = round(float(payload["y"]), 1)
        coords_changed = True

    if "lat" in payload and "lng" in payload and not coords_changed:
        station.lat = round(float(payload["lat"]), 6)
        station.lng = round(float(payload["lng"]), 6)
        # Actualizar también (x, y) con la Proyección Equirectangular Tangente Local (54 u. SVG/km)
        station.x = round(ORIGEN_SVG_X + (station.lng - LON_ORIGEN) * KM_POR_GRADO_LON * ESCALA_SVG_POR_KM, 1)
        station.y = round(ORIGEN_SVG_Y - (station.lat - LAT_ORIGEN) * KM_POR_GRADO_LAT * ESCALA_SVG_POR_KM, 1)
        coords_changed = True
    elif coords_changed:
        station.lat, station.lng = xy_to_latlng(station.x, station.y)

    if "infrastructure_type" in payload and payload["infrastructure_type"]:
        station.infrastructure_type = str(payload["infrastructure_type"])
    prev_operational_status = station.operational_status
    if "operational_status" in payload and payload["operational_status"]:
        op_st = str(payload["operational_status"]).strip()
        if op_st not in VALID_STATION_STATUSES:
            return JsonResponse({"error": f"Estado operativo inválido: {op_st}"}, status=400)
        station.operational_status = op_st
    status_actually_changed = (
        "operational_status" in payload
        and bool(payload["operational_status"])
        and station.operational_status != prev_operational_status
    )

    per_line_updates = {}
    if isinstance(payload.get("line_statuses"), dict):
        for l_code, l_st in payload["line_statuses"].items():
            clean_lc = str(l_code or "").strip()
            clean_st = str(l_st or "").strip()
            if not clean_lc:
                continue
            if clean_st not in VALID_STATION_STATUSES:
                return JsonResponse({"error": f"Estado de correspondencia inválido para Línea {clean_lc}: {clean_st}"}, status=400)
            per_line_updates[clean_lc] = clean_st
    if payload.get("target_line_code") and (payload.get("correspondence_status") or payload.get("segment_status")):
        clean_lc = str(payload.get("target_line_code") or "").strip()
        clean_st = str(payload.get("correspondence_status") or payload.get("segment_status") or "").strip()
        if clean_st not in VALID_STATION_STATUSES:
            return JsonResponse({"error": f"Estado de correspondencia inválido: {clean_st}"}, status=400)
        if clean_lc:
            per_line_updates[clean_lc] = clean_st
    if "depth_meters" in payload and payload["depth_meters"] is not None:
        station.depth_meters = float(payload["depth_meters"])
    if "platform_type" in payload and payload["platform_type"]:
        station.platform_type = str(payload["platform_type"])
    if "platform_count" in payload and payload["platform_count"] is not None:
        station.platform_count = int(payload["platform_count"])
    if "has_psd" in payload:
        station.has_psd = bool(payload["has_psd"])
    if "is_premium_stop" in payload:
        station.is_premium_stop = bool(payload["is_premium_stop"])
    if "ventilation_system" in payload and payload["ventilation_system"]:
        station.ventilation_system = str(payload["ventilation_system"])
    if "emergency_exits" in payload and payload["emergency_exits"] is not None:
        station.emergency_exits = int(payload["emergency_exits"])
    if "drainage_and_accessibility" in payload and payload["drainage_and_accessibility"]:
        station.Drainage_and_accessibility = str(payload["drainage_and_accessibility"])
    if "icon_tags" in payload and isinstance(payload["icon_tags"], list):
        clean_tags = []
        for raw_tag in payload["icon_tags"]:
            t_str = str(raw_tag).strip()
            if t_str in ALLOWED_ICON_TAGS and t_str not in clean_tags:
                clean_tags.append(t_str)
        station.icon_tags = clean_tags

    if "terminal_lines" in payload and isinstance(payload["terminal_lines"], list):
        valid_codes = set(TransitLine.objects.values_list("code", flat=True))
        clean_terminals = []
        for raw_code in payload["terminal_lines"]:
            c_str = str(raw_code).strip()
            if c_str in valid_codes and c_str not in clean_terminals:
                clean_terminals.append(c_str)
        station.terminal_lines = clean_terminals
        station.is_terminal = len(clean_terminals) > 0
    elif "is_terminal" in payload:
        station.is_terminal = bool(payload["is_terminal"])

    if "is_transfer" in payload:
        station.is_transfer = bool(payload["is_transfer"])

    if "custom_color" in payload:
        station.custom_color = str(payload["custom_color"]).strip()

    if "primary_line" in payload:
        target_line = str(payload.get("primary_line") or "").strip()
        if target_line:
            target_line_obj = TransitLine.objects.filter(code=target_line).first()
            if target_line_obj:
                ls_exists = LineStation.objects.filter(station=station, line=target_line_obj).exists()
                if not ls_exists:
                    with transaction.atomic():
                        branch_name, seq, split_ls_id = find_best_insertion_for_line(
                            target_line_obj, station.x, station.y
                        )
                        _shift_branch_sequences(target_line_obj, branch_name, seq)
                        if split_ls_id:
                            LineStation.objects.filter(id=split_ls_id).update(waypoints=[])
                        LineStation.objects.create(
                            line=target_line_obj,
                            station=station,
                            sequence=seq,
                            branch=branch_name,
                            segment_infrastructure=station.infrastructure_type,
                            segment_status=station.operational_status,
                            depth_meters=station.depth_meters,
                        )
                        target_line_obj.declared_stations_count = LineStation.objects.filter(line=target_line_obj).count()
                        target_line_obj.operational_stations_count = LineStation.objects.filter(
                            line=target_line_obj, segment_status="operational"
                        ).count()
                        target_line_obj.is_custom_modified = True
                        target_line_obj.save(
                            update_fields=["declared_stations_count", "operational_stations_count", "is_custom_modified"]
                        )
        elif target_line == "":
            LineStation.objects.filter(station=station).delete()
            station.is_transfer = False
            station.is_terminal = False
            station.terminal_lines = []

    station.is_custom_modified = True
    station.save()

    # Sincronizar los segmentos de LineStation asociados en una única consulta SQL optimizada (sin N+1)
    sync_fields = {}
    if "infrastructure_type" in payload:
        sync_fields["segment_infrastructure"] = station.infrastructure_type
    if "operational_status" in payload and not per_line_updates and not payload.get("station_only"):
        sync_fields["segment_status"] = station.operational_status
    if "depth_meters" in payload:
        sync_fields["depth_meters"] = station.depth_meters
    if sync_fields:
        LineStation.objects.filter(station=station).update(**sync_fields)

    affected_line_ids = set()
    if status_actually_changed and not per_line_updates and not payload.get("station_only"):
        affected_line_ids.update(
            LineStation.objects.filter(station=station).values_list("line_id", flat=True)
        )

    if per_line_updates:
        for l_code, st_val in per_line_updates.items():
            ln_obj = TransitLine.objects.filter(code__iexact=l_code).first()
            if ln_obj:
                updated_rows = LineStation.objects.filter(station=station, line=ln_obj).update(segment_status=st_val)
                if updated_rows:
                    affected_line_ids.add(ln_obj.id)

    for ln_id in affected_line_ids:
        ln_obj = TransitLine.objects.filter(id=ln_id).first()
        if ln_obj:
            ln_obj.operational_stations_count = LineStation.objects.filter(
                line=ln_obj, segment_status="operational"
            ).count()
            ln_obj.is_custom_modified = True
            ln_obj.save(update_fields=["operational_stations_count", "is_custom_modified"])

    current_line_statuses = (
        {
            ls.line.code: ls.segment_status
            for ls in LineStation.objects.filter(station=station).select_related("line")
        }
        if (per_line_updates or status_actually_changed)
        else {}
    )

    export_user_network_layer()

    return JsonResponse(
        {
            "ok": True,
            "station": {
                "id": station.id,
                "name": station.name,
                "x": station.x,
                "y": station.y,
                "lat": station.lat,
                "lng": station.lng,
                "operational_status": station.operational_status,
                "line_statuses": current_line_statuses,
                "icon_tags": station.icon_tags,
                "terminal_lines": station.terminal_lines,
                "is_terminal": station.is_terminal,
                "custom_color": station.custom_color,
            },
        }
    )


def snap_point_to_octilinear(anchor, target, step_deg=45.0):
    """
    Alinea el punto target respecto al ancla al múltiplo angular exacto de step_deg (45° por defecto).
    Mantiene la distancia euclidiana y proyecta exactamente sobre el rayo angular octilineal:
    0°, 45°, 90°, 135°, 180°, 225°, 270°, 315°.
    Garantiza dy == 0 en horizontales, dx == 0 en verticales y |dx| == |dy| en diagonales de 45°,
    eliminando cualquier desviación de punto flotante o redondeo trigonométrico.
    """
    ax = float(anchor[0])
    ay = float(anchor[1])
    tx = float(target[0])
    ty = float(target[1])
    dx = tx - ax
    dy = ty - ay
    dist = math.hypot(dx, dy)
    if dist < 0.5:
        return [round(tx, 1), round(ty, 1)]

    # Si step_deg es 45.0 (octilineal estándar de diagramas esquemáticos de metro)
    if abs(step_deg - 45.0) < 1e-3:
        deg = math.degrees(math.atan2(dy, dx)) % 360.0
        oct_idx = int(round(deg / 45.0)) % 8
        d_diag = round(dist * 0.7071067811865476, 1)
        d_ortho = round(dist, 1)

        if oct_idx == 0:  # 0° Este (Horizontal derecha)
            return [round(ax + d_ortho, 1), round(ay, 1)]
        elif oct_idx == 1:  # 45° Sur-Este (Diagonal abajo-derecha)
            return [round(ax + d_diag, 1), round(ay + d_diag, 1)]
        elif oct_idx == 2:  # 90° Sur (Vertical abajo)
            return [round(ax, 1), round(ay + d_ortho, 1)]
        elif oct_idx == 3:  # 135° Sur-Oeste (Diagonal abajo-izquierda)
            return [round(ax - d_diag, 1), round(ay + d_diag, 1)]
        elif oct_idx == 4:  # 180° Oeste (Horizontal izquierda)
            return [round(ax - d_ortho, 1), round(ay, 1)]
        elif oct_idx == 5:  # 225° Norte-Oeste (Diagonal arriba-izquierda)
            return [round(ax - d_diag, 1), round(ay - d_diag, 1)]
        elif oct_idx == 6:  # 270° Norte (Vertical arriba)
            return [round(ax, 1), round(ay - d_ortho, 1)]
        elif oct_idx == 7:  # 315° Norte-Este (Diagonal arriba-derecha)
            return [round(ax + d_diag, 1), round(ay - d_diag, 1)]

    raw_angle = math.atan2(dy, dx)
    step_rad = math.radians(step_deg)
    snapped_angle = round(raw_angle / step_rad) * step_rad
    return [
        round(ax + dist * math.cos(snapped_angle), 1),
        round(ay + dist * math.sin(snapped_angle), 1),
    ]


@csrf_exempt
@require_http_methods(["POST"])
def api_update_segment_waypoints(request, ls_id):
    """
    Actualiza los vértices intermedios (waypoints) del trazo geométrico de un tramo LineStation,
    permitiendo moldear libremente curvas, codos y trayectorias de cualquier línea en el mapa.
    Si payload incluye 'snap': True (o snap_angle), aplica snap octilineal a múltiplos exactos de 45°.
    """
    ls = get_object_or_404(LineStation.objects.select_related("station", "line"), id=ls_id)
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    raw_wps = payload.get("waypoints", [])
    if not isinstance(raw_wps, list):
        return JsonResponse({"error": "waypoints debe ser una lista de pares [x, y]"}, status=400)

    snap_enabled = bool(payload.get("snap", False))
    snap_step = float(payload.get("snap_angle", 45.0))

    clean_wps = []
    anchor = [float(ls.station.x), float(ls.station.y)]
    for pt in raw_wps:
        if isinstance(pt, (list, tuple)) and len(pt) >= 2:
            target = [float(pt[0]), float(pt[1])]
            if snap_enabled:
                snapped = snap_point_to_octilinear(anchor, target, step_deg=snap_step)
                clean_wps.append([round(snapped[0], 1), round(snapped[1], 1)])
                anchor = snapped
            else:
                clean_wps.append([round(target[0], 1), round(target[1], 1)])
                anchor = target

    ls.waypoints = clean_wps
    ls.save(update_fields=["waypoints"])
    ls.line.is_custom_modified = True
    ls.line.save(update_fields=["is_custom_modified"])
    export_user_network_layer()
    return JsonResponse({"ok": True, "id": ls.id, "waypoints": ls.waypoints})


@csrf_exempt
@require_http_methods(["POST"])
def api_update_line_route(request, line_code):
    """
    Actualiza el trayecto topológico (orden de paradas, inserción o eliminación de estaciones
    en la línea) o endereza todos los trazos (clear_all_waypoints) de una línea.
    """
    line = get_object_or_404(TransitLine, code=line_code)
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    if payload.get("clear_all_waypoints") or payload.get("straighten_tracks"):
        straighten_orthogonal = payload.get("straighten_orthogonal", True)
        if straighten_orthogonal:
            # Enderezar derecho a 90° o 180° dependiendo de si la orientación entre estaciones es vertical u horizontal
            branches = {}
            for ls in LineStation.objects.filter(line=line).select_related("station").order_by("sequence"):
                branches.setdefault(ls.branch, []).append(ls)

            with transaction.atomic():
                for branch_name, stops in branches.items():
                    n = len(stops)
                    if n < 2:
                        continue
                    limit = n if (line.is_circular and branch_name == "main") else (n - 1)
                    for i in range(limit):
                        ls1 = stops[i]
                        ls2 = stops[(i + 1) % n]
                        st1 = ls1.station
                        st2 = ls2.station
                        dx = float(st2.x) - float(st1.x)
                        dy = float(st2.y) - float(st1.y)

                        if abs(dx) >= abs(dy):
                            # Orientación horizontal (180° / 0°):
                            if abs(dy) < 0.5:
                                ls1.waypoints = []
                            else:
                                # Trazo horizontal (180°) de (x1, y1) a (x2, y1), luego vertical (90°) a (x2, y2)
                                ls1.waypoints = [[round(float(st2.x), 1), round(float(st1.y), 1)]]
                        else:
                            # Orientación vertical (90° / 270°):
                            if abs(dx) < 0.5:
                                ls1.waypoints = []
                            else:
                                # Trazo vertical (90°) de (x1, y1) a (x1, y2), luego horizontal (180°) a (x2, y2)
                                ls1.waypoints = [[round(float(st1.x), 1), round(float(st2.y), 1)]]
                        ls1.save(update_fields=["waypoints"])

                    if not (line.is_circular and branch_name == "main") and n > 0:
                        stops[-1].waypoints = []
                        stops[-1].save(update_fields=["waypoints"])

                line.is_custom_modified = True
                line.save(update_fields=["is_custom_modified"])
                export_user_network_layer()

            return JsonResponse({
                "ok": True,
                "line_code": line.code,
                "cleared_waypoints": True,
                "straightened": True,
                "orthogonal": True
            })
        else:
            LineStation.objects.filter(line=line).update(waypoints=[])
            line.is_custom_modified = True
            line.save(update_fields=["is_custom_modified"])
            export_user_network_layer()
            return JsonResponse({"ok": True, "line_code": line.code, "cleared_waypoints": True})

    raw_stops = payload.get("stops")
    if not isinstance(raw_stops, list) or len(raw_stops) < 2:
        return JsonResponse({"error": "Una línea debe conservar al menos 2 estaciones."}, status=400)

    existing_by_id = {ls.id: ls for ls in LineStation.objects.filter(line=line)}
    existing_by_station = {}
    for ls in existing_by_id.values():
        existing_by_station.setdefault(ls.station_id, ls)

    station_ids = [int(item["station_id"]) for item in raw_stops if "station_id" in item]
    stations_map = {s.id: s for s in Station.objects.filter(id__in=station_ids)}
    if len(station_ids) < 2 or any(sid not in stations_map for sid in station_ids):
        return JsonResponse({"error": "Una o más estaciones del trayecto no existen."}, status=400)

    with transaction.atomic():
        LineStation.objects.filter(line=line).delete()
        new_rows = []
        cum_km = 0.0
        prev_st = None
        branch_counters = {}
        for item in raw_stops:
            sid = int(item["station_id"])
            st_obj = stations_map[sid]
            ref_ls = None
            if item.get("id") and int(item["id"]) in existing_by_id:
                ref_ls = existing_by_id[int(item["id"])]
            elif sid in existing_by_station:
                ref_ls = existing_by_station[sid]

            branch_val = str(item.get("branch") or (ref_ls.branch if ref_ls else "main"))
            if item.get("sequence") is not None:
                seq_val = int(item["sequence"])
            else:
                seq_val = branch_counters.get(branch_val, 0)
                branch_counters[branch_val] = seq_val + 1

            if prev_st is not None:
                dist_svg = ((st_obj.x - prev_st.x) ** 2 + (st_obj.y - prev_st.y) ** 2) ** 0.5
                cum_km += round(dist_svg / ESCALA_SVG_POR_KM, 3)
            prev_st = st_obj

            raw_wps = item.get("waypoints", ref_ls.waypoints if ref_ls else [])
            snap_enabled = bool(item.get("snap", payload.get("snap", False)))
            snap_step = float(item.get("snap_angle", payload.get("snap_angle", 45.0)))
            clean_wps = []
            anchor = [float(st_obj.x), float(st_obj.y)]
            for p in (raw_wps if isinstance(raw_wps, list) else []):
                if isinstance(p, (list, tuple)) and len(p) >= 2:
                    target = [float(p[0]), float(p[1])]
                    if snap_enabled:
                        snapped = snap_point_to_octilinear(anchor, target, step_deg=snap_step)
                        clean_wps.append([round(snapped[0], 1), round(snapped[1], 1)])
                        anchor = snapped
                    else:
                        clean_wps.append([round(target[0], 1), round(target[1], 1)])
                        anchor = target

            new_rows.append(
                LineStation(
                    line=line,
                    station=st_obj,
                    sequence=seq_val,
                    branch=branch_val,
                    segment_infrastructure=str(
                        item.get("segment_infrastructure")
                        or (ref_ls.segment_infrastructure if ref_ls else st_obj.infrastructure_type)
                    ),
                    segment_status=str(
                        item.get("segment_status")
                        or (ref_ls.segment_status if ref_ls else st_obj.operational_status)
                    ),
                    depth_meters=float(
                        item.get("depth_meters")
                        if item.get("depth_meters") is not None
                        else (ref_ls.depth_meters if ref_ls else st_obj.depth_meters)
                    ),
                    chainage_km=round(cum_km, 3),
                    curve_radius_m=float(ref_ls.curve_radius_m if ref_ls else line.min_curve_radius_m),
                    superelevation_deg=float(ref_ls.superelevation_deg if ref_ls else 0.0),
                    tangent_length_m=float(ref_ls.tangent_length_m if ref_ls else 180.0),
                    correspondences_text=ref_ls.correspondences_text if ref_ls else "",
                    notes=ref_ls.notes if ref_ls else "",
                    waypoints=clean_wps,
                )
            )
        LineStation.objects.bulk_create(new_rows)

        line.declared_stations_count = len(new_rows)
        line.operational_stations_count = sum(1 for r in new_rows if r.segment_status == "operational")
        first_name = stations_map[int(raw_stops[0]["station_id"])].name
        last_name = stations_map[int(raw_stops[-1]["station_id"])].name
        if not line.is_circular:
            line.route_title = f"{first_name} – {last_name}"
        line.is_custom_modified = True
        line.save(update_fields=["declared_stations_count", "operational_stations_count", "route_title", "is_custom_modified"])

        # Actualizar estaciones terminales optimizadamente (filtrando candidatos en lugar de las 828 estaciones)
        if "terminal_station_ids" in payload and isinstance(payload["terminal_station_ids"], list):
            desired_term_ids = {int(x) for x in payload["terminal_station_ids"]}
        else:
            desired_term_ids = (
                {int(raw_stops[0]["station_id"])}
                if line.is_circular
                else {int(raw_stops[0]["station_id"]), int(raw_stops[-1]["station_id"])}
            )

        candidate_terminals = list(Station.objects.filter(
            models.Q(id__in=desired_term_ids) | models.Q(is_terminal=True)
        ))
        modified_terminals = []
        for st_candidate in candidate_terminals:
            cur_list = list(st_candidate.terminal_lines or [])
            has_code = line.code in cur_list
            should_have = st_candidate.id in desired_term_ids
            if should_have and not has_code:
                cur_list.append(line.code)
                st_candidate.terminal_lines = cur_list
                st_candidate.is_terminal = True
                modified_terminals.append(st_candidate)
            elif not should_have and has_code:
                cur_list = [c for c in cur_list if c != line.code]
                st_candidate.terminal_lines = cur_list
                st_candidate.is_terminal = len(cur_list) > 0
                modified_terminals.append(st_candidate)
        if modified_terminals:
            Station.objects.bulk_update(modified_terminals, ["terminal_lines", "is_terminal"])

    export_user_network_layer()

    return JsonResponse(
        {
            "ok": True,
            "line_code": line.code,
            "stops_count": len(new_rows),
            "route_title": line.route_title,
        }
    )


MAX_INFRA_TRANSITIONS_PER_LINE = 10
VALID_INFRA_METHODS = ("superficial", "subterraneo", "tunel_profundo", "elevado")
INFRA_DEFAULT_DEPTHS = {
    "superficial": 0.0,
    "subterraneo": -12.0,
    "tunel_profundo": -35.0,
    "elevado": 9.5,
}


def count_line_infra_transitions(line_stops_by_branch, is_circular=False):
    """
    Cuenta cuántos cambios de método constructivo existen entre tramos consecutivos de una línea.
    """
    total = 0
    for branch_name, stops in line_stops_by_branch.items():
        n = len(stops)
        if n < 2:
            continue
        is_circ = bool(is_circular and branch_name == "main")
        limit = n if is_circ else (n - 1)
        infras = [
            (s.segment_infrastructure if hasattr(s, "segment_infrastructure") else s.get("segment_infrastructure"))
            or "subterraneo"
            for s in stops[:limit]
        ]
        for i in range(len(infras) - 1):
            if infras[i] != infras[i + 1]:
                total += 1
        if is_circ and len(infras) > 1 and infras[-1] != infras[0]:
            total += 1
    return total


def compute_branch_infra_stretches(stops, is_circular=False, branch_name="main"):
    """
    Agrupa tramos contiguos que comparten el mismo método constructivo.
    """
    n = len(stops)
    if n < 2:
        return []
    is_circ = bool(is_circular and branch_name == "main")
    limit = n if is_circ else (n - 1)
    stretches = []
    cur = None
    for i in range(limit):
        s1 = stops[i]
        s2 = stops[(i + 1) % n]
        method = (
            s1.segment_infrastructure if hasattr(s1, "segment_infrastructure") else s1.get("segment_infrastructure")
        ) or "subterraneo"
        name1 = s1.station.name if hasattr(s1, "station") else s1.get("station_name", "")
        name2 = s2.station.name if hasattr(s2, "station") else s2.get("station_name", "")
        if cur is not None and cur["infrastructure"] == method:
            cur["end_index"] = (i + 1) % n if is_circ and i == limit - 1 else (i + 1)
            cur["to_station_name"] = name2
            cur["segment_count"] += 1
        else:
            if cur is not None:
                stretches.append(cur)
            cur = {
                "start_index": i,
                "end_index": (i + 1) % n if is_circ and i == limit - 1 else (i + 1),
                "from_station_name": name1,
                "to_station_name": name2,
                "infrastructure": method,
                "segment_count": 1,
            }
    if cur is not None:
        stretches.append(cur)
    return stretches


@csrf_exempt
@require_http_methods(["POST"])
def api_update_line_infrastructure(request, line_code):
    """
    Actualiza el método constructivo (superficial, túnel profundo, subterráneo o viaducto elevado)
    de un rango de estaciones dentro de una línea, validando el límite de 10 cambios por línea.
    """
    line = get_object_or_404(TransitLine, code=line_code)
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"ok": False, "error": "JSON inválido"}, status=400)

    infrastructure = str(payload.get("infrastructure") or "").strip()
    if infrastructure not in VALID_INFRA_METHODS:
        return JsonResponse(
            {"ok": False, "error": f"Método constructivo inválido: '{infrastructure}'."},
            status=400,
        )

    branch_name = str(payload.get("branch") or "main").strip() or "main"
    all_stops = list(
        LineStation.objects.filter(line=line).select_related("station").order_by("branch", "sequence", "id")
    )
    branches = {}
    for ls in all_stops:
        branches.setdefault(ls.branch or "main", []).append(ls)

    b_stops = branches.get(branch_name)
    if not b_stops or len(b_stops) < 2:
        return JsonResponse(
            {"ok": False, "error": f"La rama '{branch_name}' de Línea {line.code} requiere al menos 2 paradas."},
            status=400,
        )

    n = len(b_stops)
    whole_line = bool(payload.get("whole_line"))
    if whole_line:
        lo, hi = 0, n - 1
    else:
        i1 = payload.get("from_index")
        i2 = payload.get("to_index")
        if i1 is None and payload.get("from_station_id") is not None:
            fid = int(payload["from_station_id"])
            i1 = next((idx for idx, ls in enumerate(b_stops) if ls.station_id == fid), None)
        if i2 is None and payload.get("to_station_id") is not None:
            tid = int(payload["to_station_id"])
            i2 = next((idx for idx, ls in enumerate(b_stops) if ls.station_id == tid), None)
        if i1 is None or i2 is None:
            return JsonResponse({"ok": False, "error": "Debes indicar estación de inicio y término válidas."}, status=400)
        try:
            i1_int, i2_int = int(i1), int(i2)
        except (TypeError, ValueError):
            return JsonResponse({"ok": False, "error": "Índices de estación inválidos."}, status=400)
        lo, hi = min(i1_int, i2_int), max(i1_int, i2_int)
        if lo < 0 or hi >= n or lo >= hi:
            return JsonResponse(
                {"ok": False, "error": "Selecciona dos estaciones distintas en orden dentro de la línea."},
                status=400,
            )

    current_transitions = count_line_infra_transitions(branches, is_circular=line.is_circular)

    if whole_line:
        seg_indices = list(range(n))
    else:
        seg_indices = list(range(lo, hi))
        if not (line.is_circular and branch_name == "main") and hi == n - 1:
            seg_indices.append(hi)

    seg_set = set(seg_indices)
    simulated_branches = {}
    for b_key, sps in branches.items():
        if b_key != branch_name:
            simulated_branches[b_key] = sps
        else:
            simulated_branches[b_key] = [
                {
                    "segment_infrastructure": (
                        infrastructure if idx in seg_set else (ls.segment_infrastructure or "subterraneo")
                    )
                }
                for idx, ls in enumerate(sps)
            ]

    next_transitions = count_line_infra_transitions(simulated_branches, is_circular=line.is_circular)
    if next_transitions > MAX_INFRA_TRANSITIONS_PER_LINE and not (
        current_transitions > MAX_INFRA_TRANSITIONS_PER_LINE and next_transitions <= current_transitions
    ):
        return JsonResponse(
            {
                "ok": False,
                "error": (
                    f"Límite excedido: máximo {MAX_INFRA_TRANSITIONS_PER_LINE} cambios de método por línea "
                    f"(esta selección generaría {next_transitions})."
                ),
                "transitions_count": next_transitions,
                "max_transitions": MAX_INFRA_TRANSITIONS_PER_LINE,
            },
            status=400,
        )

    target_depth = INFRA_DEFAULT_DEPTHS[infrastructure]
    updated_rows = []
    affected_station_ids = set()
    for idx in sorted(seg_set):
        ls = b_stops[idx]
        ls.segment_infrastructure = infrastructure
        ls.depth_meters = target_depth
        updated_rows.append(ls)
        affected_station_ids.add(ls.station_id)
    if not whole_line and hi < n:
        # Incluir estación final del rango si es exclusiva para mantener coherencia visual si corresponde
        pass

    with transaction.atomic():
        if updated_rows:
            LineStation.objects.bulk_update(updated_rows, ["segment_infrastructure", "depth_meters"])

        shared_ids = set(
            LineStation.objects.filter(station_id__in=affected_station_ids)
            .exclude(line=line)
            .values_list("station_id", flat=True)
        )
        exclusive_ids = affected_station_ids - shared_ids
        if exclusive_ids:
            Station.objects.filter(id__in=exclusive_ids).update(
                infrastructure_type=infrastructure,
                depth_meters=target_depth,
                is_custom_modified=True,
            )

        line.is_custom_modified = True
        line.save(update_fields=["is_custom_modified"])

    export_user_network_layer()
    stretches = compute_branch_infra_stretches(b_stops, is_circular=line.is_circular, branch_name=branch_name)

    return JsonResponse(
        {
            "ok": True,
            "line_code": line.code,
            "branch": branch_name,
            "infrastructure": infrastructure,
            "updated_segments": len(range(lo, hi)) if not whole_line else (n if line.is_circular else n - 1),
            "transitions_count": next_transitions,
            "max_transitions": MAX_INFRA_TRANSITIONS_PER_LINE,
            "stretches": stretches,
        }
    )


@csrf_exempt
@require_http_methods(["POST"])
def api_update_city_outline(request, outline_id):
    """Permite editar la forma de la ciudad (polígonos, nombre, elevación, color y vértices)."""
    outline = get_object_or_404(CityOutline, id=outline_id)
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    if "name" in payload and payload["name"]:
        outline.name = str(payload["name"])
    if "color" in payload and payload["color"]:
        outline.color = str(payload["color"])
    if "opacity" in payload and payload["opacity"] is not None:
        outline.opacity = float(payload["opacity"])
    if "elevation_m" in payload and payload["elevation_m"] is not None:
        outline.elevation_m = float(payload["elevation_m"])
    if "polygon_points" in payload and isinstance(payload["polygon_points"], list):
        outline.polygon_points = payload["polygon_points"]

    outline.save()
    return JsonResponse({"ok": True, "outline_id": outline.id})


@csrf_exempt
@require_http_methods(["POST"])
def api_create_alert(request):
    """Crea una alerta manual en el Centro de Control Operativo (PCCO) y ajusta la línea."""
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    line = None
    if payload.get("line_code"):
        line = TransitLine.objects.filter(code=payload["line_code"]).first()
    station = None
    if payload.get("station_id"):
        station = Station.objects.filter(id=payload["station_id"]).first()

    alert = OperationalAlert.objects.create(
        title=payload.get("title", "Incidencia operativa reportada por PCCO"),
        description=payload.get("description", "Monitoreo en curso por brigadas de mando centralizado."),
        severity=payload.get("severity", "warning"),
        category=payload.get("category", "signaling"),
        line=line,
        station=station,
        speed_factor=float(payload.get("speed_factor", 0.75)),
        delay_seconds=int(payload.get("delay_seconds", 45)),
        is_active=True,
    )
    return JsonResponse({
        "ok": True,
        "alert_id": alert.id,
        "auto_resolve_seconds": _alert_auto_resolve_seconds(alert.severity, alert.category),
    })


_WEATHER_CACHE = {"timestamp": 0.0, "payload": None}


def _classify_edomex_weather_protocol(temp_c, humidity_pct, wind_kmh, wind_gusts_kmh, precip_mm, weather_code):
    """Calcula la condición operativa y protocolos de frenado/velocidad para EdoMex Norte."""
    wmo = int(weather_code or 0)
    gusts = max(float(wind_kmh or 0.0), float(wind_gusts_kmh or 0.0))
    precip = float(precip_mm or 0.0)
    temp = float(temp_c or 20.0)

    if wmo >= 95 or wmo in (96, 99) or precip >= 10.0:
        condition_key = "storm_hail"
        condition_label = "Tormenta Eléctrica / Granizo"
        protocol = {
            "surface_speed_factor": 0.38,
            "elevated_speed_factor": 0.35,
            "underground_speed_factor": 0.82,
            "braking_multiplier": 2.00,
            "severity": "critical",
            "action_label": "Frenado Preventivo Severo (35%–38% vel.)",
            "action_description": "Frenado anticipado al 200% de distancia, marcha de seguridad en tramos superficiales/elevados y bombeo pluvial N+2.",
        }
    elif precip >= 3.5 or wmo in (63, 65, 81, 82):
        condition_key = "heavy_rain"
        condition_label = "Lluvia Fuerte / Chubasco"
        protocol = {
            "surface_speed_factor": 0.55,
            "elevated_speed_factor": 0.52,
            "underground_speed_factor": 0.88,
            "braking_multiplier": 1.65,
            "severity": "warning",
            "action_label": "Marcha de Seguridad + Frenado Extendido",
            "action_description": "Reducción a 52%–55% en superficie y viaducto elevado por baja adherencia rueda-riel; distancia de frenado al 165%.",
        }
    elif gusts >= 40.0:
        condition_key = "high_wind"
        condition_label = "Viento Fuerte / Rachas"
        protocol = {
            "surface_speed_factor": 0.82,
            "elevated_speed_factor": 0.68,
            "underground_speed_factor": 1.00,
            "braking_multiplier": 1.30,
            "severity": "warning",
            "action_label": "Restricción en Viaductos Elevados y BRT",
            "action_description": "Reducción al 68% en tramos elevados y control lateral en autobuses articulados por rachas de viento.",
        }
    elif precip > 0.1 or wmo in (51, 53, 55, 61, 80):
        condition_key = "light_rain"
        condition_label = "Lluvia Ligera / Llovizna"
        protocol = {
            "surface_speed_factor": 0.75,
            "elevated_speed_factor": 0.72,
            "underground_speed_factor": 0.95,
            "braking_multiplier": 1.40,
            "severity": "warning",
            "action_label": "Frenado Anticipado por Piso Húmedo",
            "action_description": "Frenado progresivo anticipado (140%) y velocidad reducida a 72%–75% en tramos al aire libre.",
        }
    elif wmo in (45, 48) or (humidity_pct >= 88 and temp <= 14.0):
        condition_key = "fog"
        condition_label = "Neblina / Visibilidad Reducida"
        protocol = {
            "surface_speed_factor": 0.72,
            "elevated_speed_factor": 0.70,
            "underground_speed_factor": 0.95,
            "braking_multiplier": 1.35,
            "severity": "warning",
            "action_label": "Marcha por Balizas CBTC y Frenado 135%",
            "action_description": "Visibilidad reducida en corredor norte; luces altas de convoy y frenado anticipado en aproximación a andén.",
        }
    elif temp >= 31.0:
        condition_key = "heat"
        condition_label = "Calor Extremo / Dilatación Térmica"
        protocol = {
            "surface_speed_factor": 0.85,
            "elevated_speed_factor": 0.85,
            "underground_speed_factor": 0.95,
            "braking_multiplier": 1.15,
            "severity": "warning",
            "action_label": "Precaución Térmica en Vía (85% vel.)",
            "action_description": "Vigilancia de dilatación de riel en tramos superficiales y ventilación HVAC máxima en túneles.",
        }
    else:
        condition_key = "clear"
        condition_label = "Despejado / Parcialmente Nublado"
        protocol = {
            "surface_speed_factor": 1.00,
            "elevated_speed_factor": 1.00,
            "underground_speed_factor": 1.00,
            "braking_multiplier": 1.00,
            "severity": "info",
            "action_label": "Operación Nominal sin Restricciones",
            "action_description": "Adherencia óptima en vía. Frenado estándar CBTC y velocidad comercial al 100%.",
        }

    return condition_key, condition_label, protocol


@require_http_methods(["GET"])
def api_weather_edomex_norte(request):
    """
    Devuelve las condiciones meteorológicas en tiempo real del Norte del Estado de México
    (Cuautitlán Izcalli / Tlalnepantla / Ecatepec / Zumpango) junto con los factores
    de frenado y reducción de velocidad ferroviaria aplicables.
    """
    now_ts = time.time()
    if _WEATHER_CACHE["payload"] and (now_ts - _WEATHER_CACHE["timestamp"] < 300.0):
        return JsonResponse(_WEATHER_CACHE["payload"])

    local_now = timezone.localtime()
    payload = None

    try:
        url = (
            "https://api.open-meteo.com/v1/forecast"
            "?latitude=19.6500&longitude=-99.2100"
            "&current=temperature_2m,relative_humidity_2m,apparent_temperature,"
            "precipitation,weather_code,wind_speed_10m,wind_gusts_10m"
            "&timezone=America%2FMexico_City"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "Metrito-SIMMA/1.0"})
        with urllib.request.urlopen(req, timeout=3.5) as resp:
            raw = json.loads(resp.read().decode("utf-8"))
            cur = raw.get("current") or {}
            temp_c = round(float(cur.get("temperature_2m", 19.5)), 1)
            apparent_c = round(float(cur.get("apparent_temperature", temp_c)), 1)
            hum = int(round(float(cur.get("relative_humidity_2m", 55))))
            precip = round(float(cur.get("precipitation", 0.0)), 2)
            wind = round(float(cur.get("wind_speed_10m", 12.0)), 1)
            gusts = round(float(cur.get("wind_gusts_10m", wind + 6.0)), 1)
            wmo = int(cur.get("weather_code", 1))
            cond_key, cond_label, protocol = _classify_edomex_weather_protocol(
                temp_c, hum, wind, gusts, precip, wmo
            )
            payload = {
                "city": "Ciudad de Ámbaro",
                "climate_reference": "Norte del Estado de México",
                "location": "Ciudad de Ámbaro · Clima Norte del Estado de México (Cuautitlán · Tlalnepantla · Ecatepec · Zumpango)",
                "timezone": "America/Mexico_City",
                "timezone_label": "Cd. de Ámbaro (Centro de México · CST)",
                "observed_at": local_now.strftime("%H:%M:%S"),
                "temp_c": temp_c,
                "apparent_temp_c": apparent_c,
                "humidity_pct": hum,
                "wind_kmh": wind,
                "wind_gusts_kmh": gusts,
                "precipitation_mm": precip,
                "weather_code": wmo,
                "condition_key": cond_key,
                "condition_label": cond_label,
                "source": "Open-Meteo En Vivo (EdoMex Norte)",
                "protocol": protocol,
            }
    except Exception:
        # Modelo climático local calibrado a la climatología del Norte del EdoMex (2,250 m s.n.m.)
        hour = local_now.hour + (local_now.minute / 60.0)
        month = local_now.month
        is_rain_season = 5 <= month <= 10
        base_temp = 17.0 + 7.5 * math.sin(((hour - 9.0) / 24.0) * 2.0 * math.pi)
        if not is_rain_season:
            base_temp -= 1.5
        temp_c = round(base_temp, 1)
        hum = 68 if (hour < 8.0 or hour > 18.0) else 48
        if is_rain_season and 15.0 <= hour <= 20.5:
            hum = 78
        precip = 1.4 if (is_rain_season and 16.0 <= hour <= 19.5) else 0.0
        wind = round(11.0 + (6.0 if 14.0 <= hour <= 18.0 else 0.0), 1)
        gusts = round(wind + 8.0, 1)
        wmo = 61 if precip > 0 else (45 if (hour <= 7.0 and hum >= 75) else 2)
        cond_key, cond_label, protocol = _classify_edomex_weather_protocol(
            temp_c, hum, wind, gusts, precip, wmo
        )
        payload = {
            "city": "Ciudad de Ámbaro",
            "climate_reference": "Norte del Estado de México",
            "location": "Ciudad de Ámbaro · Clima Norte del Estado de México (Cuautitlán · Tlalnepantla · Ecatepec · Zumpango)",
            "timezone": "America/Mexico_City",
            "timezone_label": "Cd. de Ámbaro (Centro de México · CST)",
            "observed_at": local_now.strftime("%H:%M:%S"),
            "temp_c": temp_c,
            "apparent_temp_c": round(temp_c - 0.5, 1),
            "humidity_pct": hum,
            "wind_kmh": wind,
            "wind_gusts_kmh": gusts,
            "precipitation_mm": precip,
            "weather_code": wmo,
            "condition_key": cond_key,
            "condition_label": cond_label,
            "source": "Modelo Climatológico EdoMex Norte",
            "protocol": protocol,
        }

    _WEATHER_CACHE["timestamp"] = now_ts
    _WEATHER_CACHE["payload"] = payload
    return JsonResponse(payload)


@csrf_exempt
@require_http_methods(["POST"])
def api_simulate_alert(request):
    """
    Genera y activa un incidente operativo aleatorio REAL usando líneas y estaciones reales
    de la red (excluyendo eventos climáticos, los cuales se gobiernan por el clima de EdoMex Norte).
    """
    operational_lines = list(
        TransitLine.objects.exclude(status="suspended").prefetch_related("line_stations__station")
    )
    if not operational_lines:
        return JsonResponse({"error": "No hay líneas operativas disponibles para simular alertas."}, status=400)

    line = random.choice(operational_lines)
    stops = list(line.line_stations.select_related("station").all())
    station = random.choice(stops).station if stops else Station.objects.order_by("?").first()
    st_name = station.name if station else "Tramo Central"

    local_hour = timezone.localtime().hour
    is_peak = (7 <= local_hour <= 9) or (17 <= local_hour <= 20)

    templates = [
        {
            "severity": "warning",
            "category": "signaling",
            "title": f"Línea {line.code} ({st_name}): Ajuste de cantonamiento CBTC / baliza de vía",
            "description": f"Conmutación preventiva a canal secundario de señalización en el entorno de {st_name}. Marcha regulada para preservar intervalo seguro.",
            "speed_factor": round(random.uniform(0.65, 0.82), 2),
            "delay_seconds": random.randint(25, 65),
        },
        {
            "severity": "warning",
            "category": "rolling_stock",
            "title": f"Línea {line.code} ({st_name}): Revisión de puertas automáticas de andén (PSD) y convoy",
            "description": f"Inspección rápida por sensor de cierre en andén de {st_name}. Reducción temporal de velocidad en aproximación.",
            "speed_factor": round(random.uniform(0.70, 0.86), 2),
            "delay_seconds": random.randint(20, 50),
        },
        {
            "severity": "critical",
            "category": "power",
            "title": f"Línea {line.code} ({st_name}): Oscilación de tensión en Subestación 750 VCC",
            "description": f"Transferencia de carga a subestación adyacente en {st_name}. Trenes con marcha de seguridad y frenado regenerativo limitado.",
            "speed_factor": round(random.uniform(0.42, 0.62), 2),
            "delay_seconds": random.randint(75, 130),
        },
        {
            "severity": "info",
            "category": "civil",
            "title": f"Línea {line.code} ({st_name}): Cuadrilla de inspección de vía y aparato de cambio",
            "description": f"Supervisión programada de geometría de vía y agujas en zona {st_name}. Precaución al paso.",
            "speed_factor": round(random.uniform(0.80, 0.92), 2),
            "delay_seconds": random.randint(15, 35),
        },
    ]

    if is_peak or random.random() < 0.45:
        templates.append({
            "severity": "warning",
            "category": "crowding",
            "title": f"Línea {line.code} ({st_name}): Alta afluencia y despacho de tren en vacío",
            "description": f"Sobredemanda detectada en andenes de {st_name}. Regulación de frecuencia y refuerzo de flota en hora crítica.",
            "speed_factor": round(random.uniform(0.74, 0.88), 2),
            "delay_seconds": random.randint(25, 55),
        })

    chosen = random.choice(templates)

    if line and chosen["category"] == "crowding":
        line.current_occupancy_pct = min(98, (line.current_occupancy_pct or 60) + 9)
        line.save(update_fields=["current_occupancy_pct"])

    alert = OperationalAlert.objects.create(
        title=chosen["title"],
        description=chosen["description"],
        severity=chosen["severity"],
        category=chosen["category"],
        line=line,
        station=station,
        speed_factor=chosen["speed_factor"],
        delay_seconds=chosen["delay_seconds"],
        is_active=True,
    )
    return JsonResponse({
        "ok": True,
        "alert_id": alert.id,
        "title": alert.title,
        "alert": {
            "id": alert.id,
            "title": alert.title,
            "description": alert.description,
            "severity": alert.severity,
            "severity_label": alert.get_severity_display(),
            "category": alert.category,
            "category_label": alert.get_category_display(),
            "line_id": alert.line_id,
            "line_code": line.code,
            "line_color": line.color,
            "station_id": alert.station_id,
            "station_name": station.name if station else None,
            "speed_factor": alert.speed_factor,
            "delay_seconds": alert.delay_seconds,
            "is_active": alert.is_active,
            "auto_resolve_seconds": _alert_auto_resolve_seconds(alert.severity, alert.category),
            "created_at": timezone.localtime(alert.created_at).strftime("%H:%M:%S"),
        },
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_toggle_alert(request, alert_id):
    """Alterna o fuerza la resolución de una alerta en el PCCO."""
    alert = get_object_or_404(OperationalAlert, id=alert_id)
    try:
        payload = json.loads(request.body.decode("utf-8")) if request.body else {}
    except json.JSONDecodeError:
        payload = {}

    if payload.get("force_resolve"):
        alert.is_active = False
        alert.severity = "resolved"
        alert.resolved_at = alert.resolved_at or timezone.now()
        alert.save()
        return JsonResponse({
            "ok": True,
            "id": alert.id,
            "is_active": False,
            "auto_resolved": True,
        })

    alert.is_active = not alert.is_active
    if not alert.is_active:
        alert.severity = "resolved"
        alert.resolved_at = timezone.now()
    else:
        if alert.severity == "resolved":
            alert.severity = "warning"
        alert.resolved_at = None
    alert.save()
    return JsonResponse({"ok": True, "id": alert.id, "is_active": alert.is_active})


@csrf_exempt
@require_http_methods(["POST"])
def api_reset_network(request):
    """Restaura la cartografía y datos al estado maestro original de cartografia/red_metro.json."""
    result = seed_database(force_reset=True)
    return JsonResponse({"ok": True, "result": result})


@require_http_methods(["GET"])
def api_cartografia_json(request):
    """Sirve directamente el artefacto maestro validado cartografia/red_metro.json."""
    return JsonResponse(cargar_fuente_cartografica(), json_dumps_params={"ensure_ascii": False})


@require_http_methods(["GET"])
def api_cartografia_svg(request):
    """Sirve directamente el plano esquemático oficial cartografia/red_metro.svg."""
    return HttpResponse(RUTA_RED_SVG.read_text(encoding="utf-8"), content_type="image/svg+xml; charset=utf-8")


@require_http_methods(["GET"])
def api_cartografia_logo(request):
    """Sirve directamente el logotipo vectorial independiente cartografia/logo_metro.svg."""
    return HttpResponse(RUTA_LOGO_SVG.read_text(encoding="utf-8"), content_type="image/svg+xml; charset=utf-8")


# =============================================================================
# ENDPOINTS DEL EDITOR VISUAL DE RED (CREACIÓN, CONEXIÓN, TRANSFERENCIA Y PERSISTENCIA)
# =============================================================================

# =============================================================================
# HELPERS DE INSERCIÓN TOPOLÓGICA POR CERCANÍA GEOMÉTRICA
# =============================================================================

def _point_to_segment_distance(px, py, ax, ay, bx, by):
    """Distancia euclidiana mínima desde el punto (px, py) al segmento [A, B]."""
    dx = bx - ax
    dy = by - ay
    len_sq = dx * dx + dy * dy
    if len_sq <= 1e-6:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / len_sq))
    proj_x = ax + t * dx
    proj_y = ay + t * dy
    return math.hypot(px - proj_x, py - proj_y)


def _point_to_polyline_distance(px, py, pts):
    """Distancia mínima desde (px, py) a una polilínea [[x, y], ...]."""
    if not pts:
        return float("inf")
    if len(pts) == 1:
        return math.hypot(px - float(pts[0][0]), py - float(pts[0][1]))
    best = float("inf")
    for k in range(len(pts) - 1):
        d = _point_to_segment_distance(
            px, py,
            float(pts[k][0]), float(pts[k][1]),
            float(pts[k + 1][0]), float(pts[k + 1][1]),
        )
        if d < best:
            best = d
    return best


def _shift_branch_sequences(line_obj, branch, start_seq):
    """
    Desplaza sequence += 1 fila por fila en orden descendente para no violar
    unique_together = [('line', 'branch', 'sequence')] en SQLite/PostgreSQL.
    """
    rows = list(
        LineStation.objects.filter(
            line=line_obj,
            branch=branch,
            sequence__gte=start_seq,
        ).order_by("-sequence")
    )
    for row in rows:
        row.sequence += 1
        row.save(update_fields=["sequence"])


def find_best_insertion_for_line(line_obj, x, y, preferred_s1_id=None, preferred_s2_id=None):
    """
    Determina la posición topológica óptima (branch, insert_seq, split_ls_id) para insertar
    una estación o correspondencia en `line_obj` en base a su cercanía física (x, y) con los
    tramos y estaciones existentes, evitando conectarla erróneamente con una terminal lejana.
    """
    px = float(x)
    py = float(y)

    if preferred_s1_id and preferred_s2_id:
        ls1 = LineStation.objects.filter(line=line_obj, station_id=preferred_s1_id).first()
        ls2 = LineStation.objects.filter(line=line_obj, station_id=preferred_s2_id).first()
        if ls1 and ls2 and ls1.branch == ls2.branch:
            min_ls = ls1 if ls1.sequence <= ls2.sequence else ls2
            return (min_ls.branch, min_ls.sequence + 1, min_ls.id)

    all_stops = list(
        LineStation.objects.filter(line=line_obj)
        .select_related("station")
        .order_by("branch", "sequence")
    )
    if not all_stops:
        return ("main", 0, None)

    branches = {}
    for ls in all_stops:
        branches.setdefault(ls.branch or "main", []).append(ls)

    best_choice = None  # (cost, branch, insert_seq, split_ls_id)

    for branch_name, stops in branches.items():
        n = len(stops)
        if n == 1:
            st0 = stops[0].station
            d0 = math.hypot(px - float(st0.x), py - float(st0.y))
            candidate = (d0, branch_name, stops[0].sequence + 1, None)
            if best_choice is None or candidate[0] < best_choice[0]:
                best_choice = candidate
            continue

        # 1. Estación más cercana dentro de esta rama
        nearest_idx = 0
        min_st_dist = float("inf")
        for idx, ls in enumerate(stops):
            d_st = math.hypot(px - float(ls.station.x), py - float(ls.station.y))
            if d_st < min_st_dist:
                min_st_dist = d_st
                nearest_idx = idx

        # 2. Mejor tramo interior (S_i -> S_{i+1}), incluyendo cierre circular si aplica
        is_circ = bool(line_obj.is_circular and branch_name == "main")
        seg_limit = n if is_circ else (n - 1)
        best_seg_cost = float("inf")
        best_seg_dist = float("inf")
        best_seg_choice = None

        for i in range(seg_limit):
            ls_a = stops[i]
            ls_b = stops[(i + 1) % n]
            st_a = ls_a.station
            st_b = ls_b.station
            ax, ay = float(st_a.x), float(st_a.y)
            bx, by = float(st_b.x), float(st_b.y)

            wps = ls_a.waypoints if isinstance(ls_a.waypoints, list) else []
            pts = [[ax, ay]] + [[float(w[0]), float(w[1])] for w in wps if isinstance(w, (list, tuple)) and len(w) >= 2] + [[bx, by]]
            seg_dist = _point_to_polyline_distance(px, py, pts)
            direct_ab = math.hypot(bx - ax, by - ay)
            detour = (math.hypot(px - ax, py - ay) + math.hypot(bx - px, by - py)) - direct_ab
            seg_cost = (seg_dist * 1.4) + (detour * 0.6)

            if seg_cost < best_seg_cost:
                best_seg_cost = seg_cost
                best_seg_dist = seg_dist
                insert_seq = ls_a.sequence + 1
                best_seg_choice = (seg_cost, branch_name, insert_seq, ls_a.id)

        # 3. Evaluar si el punto está genuinamente MÁS ALLÁ de una terminal (solo en líneas no circulares)
        chosen_branch_candidate = best_seg_choice
        if not is_circ:
            # Extremo inicial S_0
            if nearest_idx == 0:
                s0 = stops[0].station
                s1 = stops[1].station
                v_to_p_x, v_to_p_y = px - float(s0.x), py - float(s0.y)
                v_in_x, v_in_y = float(s1.x) - float(s0.x), float(s1.y) - float(s0.y)
                dot_start = (v_to_p_x * v_in_x) + (v_to_p_y * v_in_y)
                d_s0 = math.hypot(v_to_p_x, v_to_p_y)
                if dot_start < 0 and d_s0 <= (best_seg_dist * 1.05 + 1e-6):
                    term_cand = (d_s0, branch_name, stops[0].sequence, None)
                    if chosen_branch_candidate is None or term_cand[0] <= chosen_branch_candidate[0]:
                        chosen_branch_candidate = term_cand

            # Extremo final S_{n-1}
            if nearest_idx == n - 1:
                sn = stops[-1].station
                sn_prev = stops[-2].station
                v_to_p_x, v_to_p_y = px - float(sn.x), py - float(sn.y)
                v_in_x, v_in_y = float(sn_prev.x) - float(sn.x), float(sn_prev.y) - float(sn.y)
                dot_end = (v_to_p_x * v_in_x) + (v_to_p_y * v_in_y)
                d_sn = math.hypot(v_to_p_x, v_to_p_y)
                if dot_end < 0 and d_sn <= (best_seg_dist * 1.05 + 1e-6):
                    term_cand = (d_sn, branch_name, stops[-1].sequence + 1, None)
                    if chosen_branch_candidate is None or term_cand[0] <= chosen_branch_candidate[0]:
                        chosen_branch_candidate = term_cand

        if chosen_branch_candidate is not None:
            if best_choice is None or chosen_branch_candidate[0] < best_choice[0]:
                best_choice = chosen_branch_candidate

    if best_choice is None:
        return ("main", 0, None)
    return (best_choice[1], best_choice[2], best_choice[3])


@csrf_exempt
@require_http_methods(["POST"])
def api_create_station(request):
    """
    1. AGREGAR ESTACIONES:
    Crea una nueva estación en el mapa esquemático:
    - Valida nombre obligatorio (status 400 si vacío).
    - Asigna o deduce coordenadas esquemáticas (x, y) y geográficas (lat, lng).
    - Parámetros de ingeniería civil y estado operativo.
    - Soporta estaciones huérfanas (sin línea asignada, lines=[]).
    - Asignación opcional a una o más líneas con actualización de secuencia.
    - Marca is_user_created=True.
    - Auto-persiste en la capa de edición de usuario.
    """
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    name = str(payload.get("name", "")).strip()
    if not name:
        return JsonResponse({"error": "El nombre de la estación es obligatorio."}, status=400)

    x = float(payload.get("x", 2120.0))
    y = float(payload.get("y", 1860.0))
    lat = float(payload.get("lat")) if payload.get("lat") is not None else None
    lng = float(payload.get("lng")) if payload.get("lng") is not None else None
    if lat is None or lng is None:
        lat, lng = xy_to_latlng(x, y)

    code = str(payload.get("code", "")).strip()
    if not code:
        code = f"estacion-u-{uuid.uuid4().hex[:8]}"
    elif Station.objects.filter(code=code).exists():
        code = f"{code}-{uuid.uuid4().hex[:4]}"

    infra = str(payload.get("infrastructure_type", "subterraneo")).strip()
    if infra not in dict(Station.INFRASTRUCTURE_CHOICES):
        infra = "subterraneo"

    status = str(payload.get("operational_status", "operational")).strip()
    if status not in dict(Station.STATUS_CHOICES):
        status = "operational"

    platform = str(payload.get("platform_type", "central")).strip()
    if platform not in dict(Station.PLATFORM_CHOICES):
        platform = "central"

    depth_m = float(payload.get("depth_meters", -10.0))
    platform_count = int(payload.get("platform_count", 2))
    has_psd = bool(payload.get("has_psd", True))
    icon_tags = [t for t in payload.get("icon_tags", []) if t in ALLOWED_ICON_TAGS]
    terminal_lines = [c for c in payload.get("terminal_lines", []) if TransitLine.objects.filter(code=c).exists()]

    station = Station.objects.create(
        code=code,
        name=name,
        x=round(x, 1),
        y=round(y, 1),
        lat=round(lat, 6),
        lng=round(lng, 6),
        infrastructure_type=infra,
        operational_status=status,
        depth_meters=depth_m,
        platform_type=platform,
        platform_count=platform_count,
        has_psd=has_psd,
        is_transfer=len(terminal_lines) > 1,
        is_terminal=len(terminal_lines) > 0,
        icon_tags=icon_tags,
        terminal_lines=terminal_lines,
        is_user_created=True,
        is_custom_modified=False,
    )

    # Asignación opcional a una o varias líneas (soporta 'lines', 'initial_line' o 'line_code')
    assigned_lines = []
    lines_input = payload.get("lines")
    if lines_input is None:
        init_l = payload.get("initial_line") or payload.get("line_code")
        lines_input = [init_l] if init_l else []
    if isinstance(lines_input, list):
        for line_code in lines_input:
            if not line_code:
                continue
            line_obj = TransitLine.objects.filter(code=str(line_code).strip().upper()).first()
            if not line_obj:
                line_obj = TransitLine.objects.filter(name__iexact=str(line_code).strip()).first()
            if line_obj:
                s1_id = payload.get("s1_id")
                s2_id = payload.get("s2_id")
                requested_branch = str(payload.get("branch") or "").strip()

                with transaction.atomic():
                    if requested_branch and requested_branch != "main" and line_obj.network_type == "bus_articulado":
                        branch_name = requested_branch
                        last_b_seq = (
                            LineStation.objects.filter(line=line_obj, branch=branch_name)
                            .order_by("-sequence")
                            .values_list("sequence", flat=True)
                            .first()
                        )
                        seq = (last_b_seq + 1) if last_b_seq is not None else 0
                        split_ls_id = None
                    else:
                        branch_name, seq, split_ls_id = find_best_insertion_for_line(
                            line_obj,
                            station.x,
                            station.y,
                            preferred_s1_id=s1_id,
                            preferred_s2_id=s2_id,
                        )
                    _shift_branch_sequences(line_obj, branch_name, seq)
                    if split_ls_id:
                        LineStation.objects.filter(id=split_ls_id).update(waypoints=[])

                    # Una estación insertada nunca es terminal salvo indicación explícita
                    if station.is_terminal and not terminal_lines:
                        station.is_terminal = False
                        station.terminal_lines = []
                        station.save(update_fields=["is_terminal", "terminal_lines"])

                    LineStation.objects.create(
                        line=line_obj,
                        station=station,
                        sequence=seq,
                        branch=branch_name,
                        segment_infrastructure=station.infrastructure_type,
                        segment_status=station.operational_status,
                        depth_meters=station.depth_meters,
                        chainage_km=0.0,
                        waypoints=[],
                        correspondences_text="",
                    )
                    if branch_name != "main" and line_obj.network_type == "bus_articulado":
                        geom = dict(line_obj.custom_geometry) if isinstance(line_obj.custom_geometry, dict) else {}
                        branches_meta = dict(geom.get("brt_branches") or {})
                        if branch_name in branches_meta:
                            branches_meta[branch_name] = {**branches_meta[branch_name], "terminal_station_id": station.id}
                            geom["brt_branches"] = branches_meta
                            line_obj.custom_geometry = geom

                    assigned_lines.append(line_obj.code)
                    line_obj.declared_stations_count = LineStation.objects.filter(line=line_obj).count()
                    line_obj.operational_stations_count = LineStation.objects.filter(line=line_obj, segment_status="operational").count()
                    line_obj.is_custom_modified = True
                    line_obj.save(update_fields=["declared_stations_count", "operational_stations_count", "is_custom_modified", "custom_geometry"])

    if assigned_lines:
        corr_text = "/".join(sorted(assigned_lines))
        LineStation.objects.filter(station=station).update(correspondences_text=corr_text)

    if len(assigned_lines) > 1:
        station.is_transfer = True
        station.save(update_fields=["is_transfer"])

    # Auto-persistencia en la capa de usuario
    export_user_network_layer()

    return JsonResponse({
        "ok": True,
        "station": {
            "id": station.id,
            "code": station.code,
            "name": station.name,
            "x": station.x,
            "y": station.y,
            "lat": station.lat,
            "lng": station.lng,
            "infrastructure_type": station.infrastructure_type,
            "operational_status": station.operational_status,
            "is_transfer": station.is_transfer,
            "is_terminal": station.is_terminal,
            "icon_tags": station.icon_tags,
            "terminal_lines": station.terminal_lines,
            "lines": assigned_lines,
            "is_user_created": True,
        }
    })


@csrf_exempt
@require_http_methods(["POST", "DELETE"])
def api_delete_station(request, station_id):
    """
    Elimina una estación de la red y desvincula de forma limpia sus tramos LineStation,
    re-secuenciando las líneas afectadas y persistiendo en la capa de usuario.
    """
    station = get_object_or_404(Station, id=station_id)
    station_name = station.name
    station_code = station.code
    st_id_val = station.id

    with transaction.atomic():
        affected_line_ids = list(LineStation.objects.filter(station=station).values_list("line_id", flat=True).distinct())
        LineStation.objects.filter(station=station).delete()

        for lid in affected_line_ids:
            line_obj = TransitLine.objects.filter(id=lid).first()
            if line_obj:
                main_ls = LineStation.objects.filter(line=line_obj, branch="main").order_by("sequence")
                for new_seq, row in enumerate(main_ls):
                    if row.sequence != new_seq:
                        row.sequence = new_seq
                        row.save(update_fields=["sequence"])
                line_obj.declared_stations_count = LineStation.objects.filter(line=line_obj).count()
                line_obj.operational_stations_count = LineStation.objects.filter(line=line_obj, segment_status="operational").count()
                line_obj.is_custom_modified = True
                line_obj.save(update_fields=["declared_stations_count", "operational_stations_count", "is_custom_modified"])

        station.delete()

    export_user_network_layer(deleted_station_code=station_code, deleted_station_id=st_id_val)
    return JsonResponse({
        "ok": True,
        "deleted": True,
        "deleted_id": station_id,
        "station_name": station_name
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_create_line(request):
    """
    4. AGREGAR LÍNEAS NUEVAS:
    Crea una nueva línea de metro o autobuses articulados:
    - Valida código obligatorio y único (status 400 si ya existe).
    - Valida nombre (status 400 si vacío) y color hexadecimal.
    - Soporta líneas en planificación sin paradas iniciales (0 estaciones).
    - Marca is_user_created=True.
    - Auto-persiste en la capa de edición de usuario.
    """
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    code = str(payload.get("code", "")).strip().upper()
    if not code:
        return JsonResponse({"error": "El código de línea es obligatorio."}, status=400)

    if TransitLine.objects.filter(code__iexact=code).exists():
        return JsonResponse({"error": f"El código de línea '{code}' ya existe en la red."}, status=400)

    name = str(payload.get("name", "")).strip()
    if not name:
        return JsonResponse({"error": "El nombre de la línea es obligatorio."}, status=400)

    color = str(payload.get("color", "#0052FF")).strip()
    if not color.startswith("#"):
        color = f"#{color}"

    net_type = str(payload.get("network_type", "metro")).strip()
    if net_type not in dict(TransitLine.NETWORK_TYPES):
        net_type = "metro"

    subtype = str(payload.get("line_subtype", "convencional")).strip()
    if subtype not in dict(TransitLine.SUBTYPES):
        subtype = "convencional" if net_type == "metro" else "bus_articulado"

    freq = int(payload.get("frequency_seconds", 180))
    speed = float(payload.get("max_speed_kmh", 50.0))
    length = float(payload.get("length_km", 0.0))

    line = TransitLine.objects.create(
        code=code,
        name=name,
        route_title=str(payload.get("route_title", f"{name} (En Planificación)")),
        direction_axis=str(payload.get("direction_axis", "Eje Urbano Metropolitano")),
        network_type=net_type,
        line_subtype=subtype,
        color=color,
        text_color=str(payload.get("text_color", "#FFFFFF")),
        length_km=length,
        total_track_km=round(length * 1.15, 2),
        declared_stations_count=0,
        operational_stations_count=0,
        status=str(payload.get("status", "operational")),
        frequency_seconds=freq,
        max_speed_kmh=speed,
        is_user_created=True,
        is_custom_modified=False,
    )

    # Si se especificaron estaciones iniciales en la creación
    initial_stations = payload.get("stations", [])
    if isinstance(initial_stations, list) and initial_stations:
        cum_km = 0.0
        prev_st = None
        for seq_idx, st_ref in enumerate(initial_stations):
            st_obj = None
            if isinstance(st_ref, int) or (isinstance(st_ref, str) and st_ref.isdigit()):
                st_obj = Station.objects.filter(id=int(st_ref)).first()
            elif isinstance(st_ref, str):
                st_obj = Station.objects.filter(code=st_ref).first()

            if st_obj:
                if prev_st:
                    dist_svg = ((st_obj.x - prev_st.x) ** 2 + (st_obj.y - prev_st.y) ** 2) ** 0.5
                    cum_km += round(dist_svg / ESCALA_SVG_POR_KM, 3)
                prev_st = st_obj

                LineStation.objects.create(
                    line=line,
                    station=st_obj,
                    sequence=seq_idx,
                    branch="main",
                    segment_infrastructure=st_obj.infrastructure_type,
                    segment_status=st_obj.operational_status,
                    depth_meters=st_obj.depth_meters,
                    chainage_km=round(cum_km, 3),
                    waypoints=[],
                    correspondences_text="",
                )
        line.declared_stations_count = LineStation.objects.filter(line=line).count()
        line.operational_stations_count = LineStation.objects.filter(line=line, segment_status="operational").count()
        line.save(update_fields=["declared_stations_count", "operational_stations_count", "length_km"])

    export_user_network_layer()

    return JsonResponse({
        "ok": True,
        "line": {
            "id": line.id,
            "code": line.code,
            "name": line.name,
            "route_title": line.route_title,
            "network_type": line.network_type,
            "line_subtype": line.line_subtype,
            "color": line.color,
            "text_color": line.text_color,
            "declared_stations_count": line.declared_stations_count,
            "is_user_created": True,
        }
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_create_line_segment(request):
    """
    4. AGREGAR TRAMOS:
    Crea o enlaza un nuevo tramo directo entre dos estaciones en una línea dada:
    - Valida que la línea y ambas estaciones existan.
    - Valida from_station_id != to_station_id.
    - Control de duplicados: si ya existe una conexión directa contigua en esa línea,
      rechaza con status 400: "Ya existe un tramo directo entre estas estaciones en la línea".
    - Inserta la conexión con secuencia adecuada.
    - Auto-persiste en la capa de edición de usuario.
    """
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    line_code = str(payload.get("line_code", "")).strip()
    line = TransitLine.objects.filter(code=line_code).first()
    if not line:
        return JsonResponse({"error": f"La línea '{line_code}' no existe."}, status=400)

    s1_id = payload.get("from_station_id")
    s2_id = payload.get("to_station_id")
    if not s1_id or not s2_id:
        return JsonResponse({"error": "Se requieren 'from_station_id' y 'to_station_id'."}, status=400)

    try:
        s1_id = int(s1_id)
        s2_id = int(s2_id)
    except (ValueError, TypeError):
        return JsonResponse({"error": "Los IDs de estación deben ser numéricos."}, status=400)

    if s1_id == s2_id:
        return JsonResponse({"error": "No se puede conectar una estación consigo misma."}, status=400)

    st1 = Station.objects.filter(id=s1_id).first()
    st2 = Station.objects.filter(id=s2_id).first()
    if not st1 or not st2:
        return JsonResponse({"error": "Una o ambas estaciones no existen en la red."}, status=400)

    # Validar restricción entre líneas: impedir conectar estaciones pertenecientes a otras líneas si no forman parte de esta línea
    st1_lines = set(LineStation.objects.filter(station=st1).values_list("line_id", flat=True))
    st2_lines = set(LineStation.objects.filter(station=st2).values_list("line_id", flat=True))

    auto_correspondence = payload.get("auto_correspondence", False)
    if not auto_correspondence:
        if st1_lines and line.id not in st1_lines:
            return JsonResponse({
                "error": f"La estación '{st1.name}' pertenece a otra línea y no a la Línea {line.code}. Para conectarla, incorpórala primero como correspondencia."
            }, status=400)

        if st2_lines and line.id not in st2_lines:
            return JsonResponse({
                "error": f"La estación '{st2.name}' pertenece a otra línea y no a la Línea {line.code}. Para conectarla, incorpórala primero como correspondencia."
            }, status=400)
    else:
        # En modo trazado directo interactivo estilo MetroMapMaker, incorporar automáticamente a la línea como correspondencia
        if st1_lines and line.id not in st1_lines:
            st1.is_transfer = True
            st1.save(update_fields=["is_transfer"])
        if st2_lines and line.id not in st2_lines:
            st2.is_transfer = True
            st2.save(update_fields=["is_transfer"])

    # Validar duplicados en la línea: verificar si ya existe un tramo directo contiguo entre st1 y st2 en la misma rama
    branches_stops = {}
    for ls_item in LineStation.objects.filter(line=line).order_by("sequence"):
        branches_stops.setdefault(ls_item.branch, []).append(ls_item)
    for b_stops in branches_stops.values():
        for idx in range(len(b_stops) - 1):
            pair = {b_stops[idx].station_id, b_stops[idx + 1].station_id}
            if {s1_id, s2_id} == pair:
                return JsonResponse({
                    "error": f"Ya existe un tramo directo entre las estaciones '{st1.name}' y '{st2.name}' en la Línea {line.code}."
                }, status=400)

    requested_branch = str(payload.get("branch") or "").strip()
    if requested_branch and requested_branch != "main" and line.network_type == "bus_articulado":
        st1_ls = LineStation.objects.filter(line=line, station=st1, branch=requested_branch).first()
        st2_ls = LineStation.objects.filter(line=line, station=st2, branch=requested_branch).first()
        target_branch = requested_branch
    else:
        st1_ls = LineStation.objects.filter(line=line, station=st1).first()
        st2_ls = LineStation.objects.filter(line=line, station=st2).first()
        target_branch = st1_ls.branch if st1_ls else (st2_ls.branch if st2_ls else "main")

    # Calcular waypoints ortogonales automáticos (90° o 180°) si no se especificaron
    provided_wps = payload.get("waypoints")
    if provided_wps is not None and isinstance(provided_wps, list) and len(provided_wps) > 0:
        segment_wps = provided_wps
    else:
        dx = float(st2.x) - float(st1.x)
        dy = float(st2.y) - float(st1.y)
        if abs(dx) >= abs(dy):
            segment_wps = [] if abs(dy) < 0.5 else [[round(float(st2.x), 1), round(float(st1.y), 1)]]
        else:
            segment_wps = [] if abs(dx) < 0.5 else [[round(float(st1.x), 1), round(float(st2.y), 1)]]

    with transaction.atomic():
        def _shift_sequences_forward(target_seq, branch):
            for row in LineStation.objects.filter(line=line, branch=branch, sequence__gte=target_seq).order_by("-sequence"):
                row.sequence += 1
                row.save(update_fields=["sequence"])

        if not st1_ls and not st2_ls:
            last_seq = LineStation.objects.filter(line=line, branch=target_branch).order_by("-sequence").values_list("sequence", flat=True).first()
            seq = (last_seq + 1) if last_seq is not None else 0
            LineStation.objects.create(
                line=line, station=st1, sequence=seq, branch=target_branch,
                segment_infrastructure=st1.infrastructure_type, segment_status=st1.operational_status,
                depth_meters=st1.depth_meters, waypoints=[]
            )
            LineStation.objects.create(
                line=line, station=st2, sequence=seq + 1, branch=target_branch,
                segment_infrastructure=st2.infrastructure_type, segment_status=st2.operational_status,
                depth_meters=st2.depth_meters, waypoints=segment_wps
            )
        elif st1_ls and not st2_ls:
            last_seq = LineStation.objects.filter(line=line, branch=st1_ls.branch).order_by("-sequence").values_list("sequence", flat=True).first()
            if st1_ls.sequence == 0 and last_seq is not None and last_seq > 0:
                next_ls = LineStation.objects.filter(line=line, branch=st1_ls.branch, sequence=1).select_related("station").first()
                if next_ls:
                    d_before = math.hypot(float(st2.x) - float(st1.x), float(st2.y) - float(st1.y))
                    d_after = math.hypot(float(st2.x) - float(next_ls.station.x), float(st2.y) - float(next_ls.station.y))
                    insert_seq = 0 if d_before < d_after else 1
                else:
                    insert_seq = 1
            elif last_seq is not None and st1_ls.sequence == last_seq:
                insert_seq = last_seq + 1
            else:
                prev_ls = LineStation.objects.filter(line=line, branch=st1_ls.branch, sequence=st1_ls.sequence - 1).select_related("station").first()
                next_ls = LineStation.objects.filter(line=line, branch=st1_ls.branch, sequence=st1_ls.sequence + 1).select_related("station").first()
                detour_before = (
                    math.hypot(float(st2.x) - float(prev_ls.station.x), float(st2.y) - float(prev_ls.station.y)) +
                    math.hypot(float(st1.x) - float(st2.x), float(st1.y) - float(st2.y)) -
                    math.hypot(float(prev_ls.station.x) - float(st1.x), float(prev_ls.station.y) - float(st1.y))
                ) if prev_ls else 1e9
                detour_after = (
                    math.hypot(float(st2.x) - float(next_ls.station.x), float(st2.y) - float(next_ls.station.y)) +
                    math.hypot(float(st1.x) - float(st2.x), float(st1.y) - float(st2.y)) -
                    math.hypot(float(next_ls.station.x) - float(st1.x), float(next_ls.station.y) - float(st1.y))
                ) if next_ls else 1e9
                insert_seq = st1_ls.sequence if detour_before < detour_after else (st1_ls.sequence + 1)

            _shift_sequences_forward(insert_seq, st1_ls.branch)
            LineStation.objects.create(
                line=line, station=st2, sequence=insert_seq, branch=st1_ls.branch,
                segment_infrastructure=st2.infrastructure_type, segment_status=st2.operational_status,
                depth_meters=st2.depth_meters, waypoints=segment_wps
            )
        elif not st1_ls and st2_ls:
            last_seq = LineStation.objects.filter(line=line, branch=st2_ls.branch).order_by("-sequence").values_list("sequence", flat=True).first()
            if st2_ls.sequence == 0 and last_seq is not None and last_seq > 0:
                next_ls = LineStation.objects.filter(line=line, branch=st2_ls.branch, sequence=1).select_related("station").first()
                if next_ls:
                    d_before = math.hypot(float(st1.x) - float(st2.x), float(st1.y) - float(st2.y))
                    d_after = math.hypot(float(st1.x) - float(next_ls.station.x), float(st1.y) - float(next_ls.station.y))
                    insert_seq = 0 if d_before < d_after else 1
                else:
                    insert_seq = 1
            elif last_seq is not None and st2_ls.sequence == last_seq:
                insert_seq = last_seq + 1
            else:
                prev_ls = LineStation.objects.filter(line=line, branch=st2_ls.branch, sequence=st2_ls.sequence - 1).select_related("station").first()
                next_ls = LineStation.objects.filter(line=line, branch=st2_ls.branch, sequence=st2_ls.sequence + 1).select_related("station").first()
                detour_before = (
                    math.hypot(float(st1.x) - float(prev_ls.station.x), float(st1.y) - float(prev_ls.station.y)) +
                    math.hypot(float(st2.x) - float(st1.x), float(st2.y) - float(st1.y)) -
                    math.hypot(float(prev_ls.station.x) - float(st2.x), float(prev_ls.station.y) - float(st2.y))
                ) if prev_ls else 1e9
                detour_after = (
                    math.hypot(float(st1.x) - float(next_ls.station.x), float(st1.y) - float(next_ls.station.y)) +
                    math.hypot(float(st2.x) - float(st1.x), float(st2.y) - float(st1.y)) -
                    math.hypot(float(next_ls.station.x) - float(st2.x), float(next_ls.station.y) - float(st2.y))
                ) if next_ls else 1e9
                insert_seq = st2_ls.sequence if detour_before < detour_after else (st2_ls.sequence + 1)

            _shift_sequences_forward(insert_seq, st2_ls.branch)
            LineStation.objects.create(
                line=line, station=st1, sequence=insert_seq, branch=st2_ls.branch,
                segment_infrastructure=st1.infrastructure_type, segment_status=st1.operational_status,
                depth_meters=st1.depth_meters, waypoints=segment_wps
            )
        else:
            insert_seq = st1_ls.sequence + 1
            _shift_sequences_forward(insert_seq, st1_ls.branch)
            LineStation.objects.create(
                line=line, station=st2, sequence=insert_seq, branch=st1_ls.branch,
                segment_infrastructure=st2.infrastructure_type, segment_status=st2.operational_status,
                depth_meters=st2.depth_meters, waypoints=segment_wps
            )

        if target_branch != "main" and line.network_type == "bus_articulado":
            last_branch_ls = LineStation.objects.filter(line=line, branch=target_branch).order_by("-sequence").first()
            if last_branch_ls:
                geom = dict(line.custom_geometry) if isinstance(line.custom_geometry, dict) else {}
                branches_meta = dict(geom.get("brt_branches") or {})
                if target_branch in branches_meta:
                    branches_meta[target_branch] = {
                        **branches_meta[target_branch],
                        "terminal_station_id": last_branch_ls.station_id,
                    }
                    geom["brt_branches"] = branches_meta
                    line.custom_geometry = geom

        line.declared_stations_count = LineStation.objects.filter(line=line).count()
        line.operational_stations_count = LineStation.objects.filter(line=line, segment_status="operational").count()
        first_ls = LineStation.objects.filter(line=line, branch="main").order_by("sequence").first()
        last_ls = LineStation.objects.filter(line=line, branch="main").order_by("-sequence").first()
        if first_ls and last_ls and not line.is_circular:
            line.route_title = f"{first_ls.station.name} – {last_ls.station.name}"
        line.is_custom_modified = True
        line.save(update_fields=["declared_stations_count", "operational_stations_count", "route_title", "is_custom_modified", "custom_geometry"])

        # Sincronizar correspondencias y estado de transbordo en ambas estaciones
        for st in (st1, st2):
            served_lines = list(LineStation.objects.filter(station=st).values_list("line__code", flat=True).distinct())
            st.is_transfer = len(served_lines) > 1
            st.save(update_fields=["is_transfer"])
            corr_str = "/".join(sorted(served_lines))
            LineStation.objects.filter(station=st).update(correspondences_text=corr_str)

    export_user_network_layer()

    return JsonResponse({
        "ok": True,
        "line_code": line.code,
        "from_station": st1.name,
        "to_station": st2.name,
        "total_stops": line.declared_stations_count,
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_create_correspondence(request):
    """
    2. AGREGAR CORRESPONDENCIAS:
    Conecta estaciones de distintas líneas como transbordos (nodo de transferencia):
    - Escenario 1: Conectar estación a una nueva línea (station_id, target_line_code).
    - Escenario 2: Enlazar dos estaciones como nodo de transferencia (station_id, station_id_2).
    - Validación intra-línea: si la estación ya pertenece a la línea destino,
      rechaza con status 400: "No se puede crear correspondencia entre la misma línea".
    - Marca is_transfer=True en las estaciones involucradas.
    - Sincroniza correspondences_text en LineStation.
    - Auto-persiste en la capa de edición de usuario.
    """
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    def find_station(val):
        if val is None or val == "":
            return None
        st_match = None
        try:
            st_match = Station.objects.filter(id=int(val)).first()
        except (ValueError, TypeError):
            pass
        if not st_match:
            st_match = Station.objects.filter(code=str(val).strip()).first()
        if not st_match:
            st_match = Station.objects.filter(name__iexact=str(val).strip()).first()
        if not st_match and " (" in str(val):
            clean_name = str(val).split(" (")[0].strip()
            st_match = Station.objects.filter(name__iexact=clean_name).first()
        return st_match

    def find_line(val):
        if not val:
            return None
        v_str = str(val).strip()
        ln_match = TransitLine.objects.filter(code=v_str.upper()).first()
        if not ln_match:
            try:
                ln_match = TransitLine.objects.filter(id=int(v_str)).first()
            except (ValueError, TypeError):
                pass
        if not ln_match:
            for prefix in ["Línea ", "Linea ", "Line ", "L"]:
                if v_str.lower().startswith(prefix.lower()):
                    candidate = v_str[len(prefix):].strip().upper()
                    ln_match = TransitLine.objects.filter(code=candidate).first()
                    if ln_match:
                        break
        if not ln_match:
            ln_match = TransitLine.objects.filter(name__iexact=v_str).first()
        return ln_match

    raw_s1 = payload.get("station_id") or payload.get("station_id_1") or payload.get("station1")
    raw_s2 = payload.get("station_id_2") or payload.get("station2")
    raw_line = payload.get("target_line_code") or payload.get("line_code") or payload.get("target_line")
    action = payload.get("action", "").lower().strip()

    if action in ["remove", "delete"]:
        st = find_station(raw_s1)
        if not st:
            return JsonResponse({"error": "La estación no existe."}, status=400)
        target_line = find_line(raw_line)
        if not target_line:
            return JsonResponse({"error": f"La línea '{raw_line}' no existe."}, status=400)

        ls_qs = LineStation.objects.filter(line=target_line, station=st)
        if not ls_qs.exists():
            return JsonResponse({"error": f"La estación '{st.name}' no pertenece a la Línea {target_line.code}."}, status=400)

        try:
            with transaction.atomic():
                ls_qs.delete()
                # Renumerar de forma consistente las secuencias de todas las ramas de la línea
                branches = set(LineStation.objects.filter(line=target_line).values_list("branch", flat=True))
                for b_name in branches:
                    branch_stops = list(LineStation.objects.filter(line=target_line, branch=b_name).order_by("sequence"))
                    for new_seq, ls_item in enumerate(branch_stops):
                        if ls_item.sequence != new_seq:
                            ls_item.sequence = new_seq
                            ls_item.save(update_fields=["sequence"])

                target_line.declared_stations_count = LineStation.objects.filter(line=target_line).count()
                target_line.operational_stations_count = LineStation.objects.filter(line=target_line, segment_status="operational").count()
                first_ls = LineStation.objects.filter(line=target_line, branch="main").order_by("sequence").first()
                last_ls = LineStation.objects.filter(line=target_line, branch="main").order_by("-sequence").first()
                if first_ls and last_ls and not target_line.is_circular:
                    target_line.route_title = f"{first_ls.station.name} – {last_ls.station.name}"
                target_line.is_custom_modified = True
                target_line.save(update_fields=["declared_stations_count", "operational_stations_count", "route_title", "is_custom_modified"])

                served_count = LineStation.objects.filter(station=st).count()
                if served_count <= 1:
                    st.is_transfer = False
                cur_terms = list(st.terminal_lines or [])
                if target_line.code in cur_terms:
                    st.terminal_lines = [c for c in cur_terms if c != target_line.code]
                    st.is_terminal = len(st.terminal_lines) > 0
                st.is_custom_modified = True
                st.save(update_fields=["is_transfer", "is_terminal", "terminal_lines", "is_custom_modified"])

                served_codes = list(LineStation.objects.filter(station=st).values_list("line__code", flat=True).distinct())
                corr_text = "/".join(sorted(served_codes))
                LineStation.objects.filter(station=st).update(correspondences_text=corr_text)

            export_user_network_layer()
            return JsonResponse({
                "ok": True,
                "removed": True,
                "station_id": st.id,
                "station_name": st.name,
                "line_code": target_line.code,
                "served_lines": sorted(served_codes),
            })
        except Exception as exc:
            return JsonResponse({"error": f"Error al desconectar correspondencia: {str(exc)}"}, status=500)

    MAX_CORRESPONDENCES_PER_STATION = 10

    raw_lines_input = (
        payload.get("target_line_codes")
        or payload.get("target_lines")
        or payload.get("lines")
        or payload.get("target_line_code")
        or payload.get("line_code")
        or payload.get("target_line")
    )

    if raw_s1 and raw_lines_input:
        st = find_station(raw_s1)
        if not st:
            return JsonResponse({"error": "La estación no existe."}, status=400)

        if isinstance(raw_lines_input, list):
            lines_list = raw_lines_input
        elif isinstance(raw_lines_input, str) and "," in raw_lines_input:
            lines_list = [c.strip() for c in raw_lines_input.split(",") if c.strip()]
        else:
            lines_list = [raw_lines_input]

        seen_codes = set()
        clean_lines = []
        for x in lines_list:
            if x is not None:
                val = str(x).strip()
                if val and val not in seen_codes:
                    seen_codes.add(val)
                    clean_lines.append(val)

        if not clean_lines:
            return JsonResponse({"error": "Debes especificar al menos una línea válida para la correspondencia."}, status=400)

        current_line_ids = set(LineStation.objects.filter(station=st).values_list("line_id", flat=True))
        current_count = len(current_line_ids)

        if current_count >= MAX_CORRESPONDENCES_PER_STATION:
            return JsonResponse({
                "error": f"Límite alcanzado: La estación '{st.name}' ya cuenta con el máximo permitido de {MAX_CORRESPONDENCES_PER_STATION} correspondencias/líneas operativas."
            }, status=400)

        valid_target_lines = []
        already_operating_codes = []
        for l_item in clean_lines:
            target_line = find_line(l_item)
            if not target_line:
                return JsonResponse({"error": f"La línea '{l_item}' no existe."}, status=400)
            if target_line.id in current_line_ids or target_line in valid_target_lines:
                already_operating_codes.append(target_line.code)
            else:
                valid_target_lines.append(target_line)

        if not valid_target_lines:
            if len(already_operating_codes) == 1:
                return JsonResponse({
                    "error": f"No se puede crear correspondencia entre la misma línea: '{st.name}' ya forma parte de la Línea {already_operating_codes[0]}."
                }, status=400)
            else:
                return JsonResponse({
                    "error": f"No se puede crear correspondencia: '{st.name}' ya forma parte de las líneas seleccionadas ({', '.join(already_operating_codes)})."
                }, status=400)

        if current_count + len(valid_target_lines) > MAX_CORRESPONDENCES_PER_STATION:
            disponibles = MAX_CORRESPONDENCES_PER_STATION - current_count
            return JsonResponse({
                "error": f"Límite excedido: una estación puede tener como máximo {MAX_CORRESPONDENCES_PER_STATION} correspondencias. '{st.name}' cuenta con {current_count} líneas activas y solo puede agregar hasta {disponibles} más (intentando agregar {len(valid_target_lines)})."
            }, status=400)

        inserted_positions = {}
        with transaction.atomic():
            for target_line in valid_target_lines:
                branch_name, seq, split_ls_id = find_best_insertion_for_line(
                    target_line,
                    st.x,
                    st.y,
                )
                _shift_branch_sequences(target_line, branch_name, seq)
                if split_ls_id:
                    LineStation.objects.filter(id=split_ls_id).update(waypoints=[])

                LineStation.objects.create(
                    line=target_line,
                    station=st,
                    sequence=seq,
                    branch=branch_name,
                    segment_infrastructure=st.infrastructure_type,
                    segment_status=st.operational_status,
                    depth_meters=st.depth_meters,
                    chainage_km=0.0,
                    waypoints=[],
                    correspondences_text="",
                )

                # Encontrar estación vecina más cercana en esa línea para trazabilidad
                nearest_ls = (
                    LineStation.objects.filter(line=target_line, branch=branch_name)
                    .exclude(station=st)
                    .select_related("station")
                )
                nearest_name = None
                nearest_d = float("inf")
                for cand in nearest_ls:
                    d = math.hypot(float(cand.station.x) - float(st.x), float(cand.station.y) - float(st.y))
                    if d < nearest_d:
                        nearest_d = d
                        nearest_name = cand.station.name

                inserted_positions[target_line.code] = {
                    "branch": branch_name,
                    "sequence": seq,
                    "nearest_station": nearest_name,
                }

                target_line.declared_stations_count = LineStation.objects.filter(line=target_line).count()
                target_line.operational_stations_count = LineStation.objects.filter(line=target_line, segment_status="operational").count()
                target_line.is_custom_modified = True
                target_line.save(update_fields=["declared_stations_count", "operational_stations_count", "is_custom_modified"])

            st.is_transfer = True
            st.is_custom_modified = True
            st.save(update_fields=["is_transfer", "is_custom_modified"])

            served_codes = list(LineStation.objects.filter(station=st).values_list("line__code", flat=True).distinct())
            corr_text = "/".join(sorted(served_codes))
            LineStation.objects.filter(station=st).update(correspondences_text=corr_text)

        export_user_network_layer()
        return JsonResponse({
            "ok": True,
            "station_id": st.id,
            "station_name": st.name,
            "is_transfer": True,
            "line_code": valid_target_lines[0].code if len(valid_target_lines) == 1 else None,
            "added_lines": [l.code for l in valid_target_lines],
            "served_lines": sorted(served_codes),
            "total_lines_count": len(served_codes),
            "inserted_positions": inserted_positions,
        })

    elif raw_s1 and raw_s2:
        st1 = find_station(raw_s1)
        st2 = find_station(raw_s2)
        if not st1 or not st2:
            return JsonResponse({"error": "Una o ambas estaciones no existen."}, status=400)

        if st1.id == st2.id:
            return JsonResponse({"error": "No se puede crear correspondencia de una estación consigo misma."}, status=400)

        lines_st1 = set(LineStation.objects.filter(station=st1).values_list("line__code", flat=True))
        lines_st2 = set(LineStation.objects.filter(station=st2).values_list("line__code", flat=True))

        if lines_st1 and lines_st1 == lines_st2 and len(lines_st1) == 1:
            return JsonResponse({
                "error": "No se puede crear correspondencia entre la misma línea: ambas estaciones pertenecen únicamente a la misma línea."
            }, status=400)

        all_lines = sorted(list(lines_st1.union(lines_st2)))
        if len(all_lines) > MAX_CORRESPONDENCES_PER_STATION:
            return JsonResponse({
                "error": f"Límite excedido: La unión de correspondencias generaría {len(all_lines)} líneas (el máximo permitido por estación es {MAX_CORRESPONDENCES_PER_STATION})."
            }, status=400)

        with transaction.atomic():
            st1.is_transfer = True
            st2.is_transfer = True
            st1.is_custom_modified = True
            st2.is_custom_modified = True

            # Reciprocidad en terminal_lines solo cuando ambas estaciones son terminales
            valid_line_codes = set(TransitLine.objects.values_list("code", flat=True))
            t1 = {c for c in (st1.terminal_lines or []) if c in valid_line_codes}
            t2 = {c for c in (st2.terminal_lines or []) if c in valid_line_codes}
            if t1 and t2:
                combined_terminals = sorted(t1.union(t2))
                st1.terminal_lines = combined_terminals
                st2.terminal_lines = combined_terminals
                st1.is_terminal = True
                st2.is_terminal = True

            st1.save(update_fields=["is_transfer", "is_custom_modified", "terminal_lines", "is_terminal"])
            st2.save(update_fields=["is_transfer", "is_custom_modified", "terminal_lines", "is_terminal"])

            all_lines = sorted(list(lines_st1.union(lines_st2)))
            corr_text = "/".join(all_lines)
            LineStation.objects.filter(station__in=[st1, st2]).update(correspondences_text=corr_text)

        corridor_data = None
        dist_px = math.hypot(st1.x - st2.x, st1.y - st2.y)
        if dist_px >= 10.0:
            waypoints = compute_corridor_snapped_waypoints([st1.x, st1.y], [st2.x, st2.y], "octilinear")
            poly_px = _polyline_length_px([[st1.x, st1.y], *waypoints, [st2.x, st2.y]])
            dist_m = max(30.0, round(poly_px * 18.5, 1))
            walk_min = max(1, round(dist_m / 75.0))
            corr_id = f"corridor-{min(st1.id, st2.id)}-{max(st1.id, st2.id)}"
            corridor_data = {
                "id": corr_id,
                "station1_id": st1.id,
                "station2_id": st2.id,
                "from_station_id": st1.id,
                "to_station_id": st2.id,
                "station1_name": st1.name,
                "station2_name": st2.name,
                "distance_m": dist_m,
                "distance_meters": dist_m,
                "walking_minutes": walk_min,
                "status": "operational",
                "waypoints": waypoints,
            }
            ex_corrs = [c for c in get_cached_transfer_corridors() if c.get("id") != corr_id]
            ex_corrs.append(corridor_data)
            set_cached_transfer_corridors(ex_corrs)

        export_user_network_layer()

        return JsonResponse({
            "ok": True,
            "station_1": st1.name,
            "station_2": st2.name,
            "is_transfer": True,
            "combined_lines": all_lines,
            "corridor": corridor_data,
        })

    return JsonResponse({"error": "Parámetros insuficientes para crear correspondencia."}, status=400)


@csrf_exempt
@require_http_methods(["POST"])
def api_save_user_edits(request):
    """
    5. PERSISTENCIA DE CAMBIOS:
    Persiste de forma explícita el estado actual de la red editada en
    UserNetworkEditLayer (SQLite) y en cartografia/user_network_edits.json.
    """
    result = export_user_network_layer()
    return JsonResponse({"ok": True, "result": result})


@csrf_exempt
@require_http_methods(["POST"])
def api_discard_user_edits(request):
    """
    Restaura la cartografía al Plan Maestro original de cartografia/red_metro.json.
    """
    result = seed_database(force_reset=True)
    return JsonResponse({"ok": True, "result": result})


@require_http_methods(["GET"])
def api_editor_status(request):
    """
    Devuelve métricas e información del estado de la capa de usuario.
    """
    layer = UserNetworkEditLayer.objects.filter(is_active=True).first()
    return JsonResponse({
        "has_user_layer": layer is not None,
        "user_stations_count": Station.objects.filter(is_user_created=True).count(),
        "user_lines_count": TransitLine.objects.filter(is_user_created=True).count(),
        "modified_stations_count": Station.objects.filter(is_custom_modified=True).count(),
        "modified_lines_count": TransitLine.objects.filter(is_custom_modified=True).count(),
        "last_updated": layer.updated_at.strftime("%Y-%m-%d %H:%M:%S") if layer and layer.updated_at else None,
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_create_transfer_corridor(request):
    """
    Crea un pasillo de correspondencia peatonal entre dos estaciones distantes.
    Enlaza transbordo, calcula distancia métrica y persiste en UserNetworkEditLayer.
    """
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    st1_id = (
        payload.get("station_id")
        or payload.get("station_id_1")
        or payload.get("station1_id")
        or payload.get("from_station_id")
        or payload.get("fromStationId")
    )
    st2_id = (
        payload.get("station_id_2")
        or payload.get("station2_id")
        or payload.get("to_station_id")
        or payload.get("toStationId")
    )
    waypoints = _sanitize_corridor_waypoints(payload.get("waypoints", []))
    snap_mode = str(payload.get("snap_mode") or "octilinear").strip().lower()

    corridor_status = str(payload.get("status") or "operational").strip()
    if corridor_status not in VALID_CORRIDOR_STATUSES:
        return JsonResponse({"error": f"Estado de pasillo inválido: {corridor_status}"}, status=400)

    if not st1_id or not st2_id:
        return JsonResponse({"error": "Se requieren ambas estaciones (station_id y station_id_2)"}, status=400)

    st1 = Station.objects.filter(id=int(st1_id)).first()
    st2 = Station.objects.filter(id=int(st2_id)).first()
    if not st1 or not st2:
        return JsonResponse({"error": "Una o ambas estaciones no existen."}, status=400)

    if st1.id == st2.id:
        return JsonResponse({"error": "No se puede tender un pasillo consigo misma."}, status=400)

    # Asegurar correspondencia entre ambas
    st1.is_transfer = True
    st2.is_transfer = True
    st1.is_custom_modified = True
    st2.is_custom_modified = True
    st1.save(update_fields=["is_transfer", "is_custom_modified"])
    st2.save(update_fields=["is_transfer", "is_custom_modified"])

    lines_st1 = set(LineStation.objects.filter(station=st1).values_list("line__code", flat=True))
    lines_st2 = set(LineStation.objects.filter(station=st2).values_list("line__code", flat=True))
    all_lines = sorted(list(lines_st1.union(lines_st2)))
    corr_text = "/".join(all_lines)
    LineStation.objects.filter(station__in=[st1, st2]).update(correspondences_text=corr_text)

    if not waypoints and payload.get("snap", True):
        waypoints = compute_corridor_snapped_waypoints([st1.x, st1.y], [st2.x, st2.y], mode=snap_mode)
    dist_px = _polyline_length_px([[st1.x, st1.y], *waypoints, [st2.x, st2.y]])
    dist_m = float(payload.get("distance_meters") or payload.get("distance_m") or max(30.0, round(dist_px * 18.5, 1)))
    walk_min = int(payload.get("walking_minutes") or max(1, round(dist_m / 75.0)))
    corr_id = payload.get("id") or f"corridor-{min(st1.id, st2.id)}-{max(st1.id, st2.id)}"

    corridor_data = {
        "id": corr_id,
        "station1_id": st1.id,
        "station2_id": st2.id,
        "from_station_id": st1.id,
        "to_station_id": st2.id,
        "station1_name": st1.name,
        "station2_name": st2.name,
        "distance_m": dist_m,
        "distance_meters": dist_m,
        "walking_minutes": walk_min,
        "status": corridor_status,
        "waypoints": waypoints,
    }

    ex_corrs = [c for c in get_cached_transfer_corridors() if c.get("id") != corr_id]
    ex_corrs.append(corridor_data)
    set_cached_transfer_corridors(ex_corrs)

    export_user_network_layer()
    return JsonResponse({
        "ok": True,
        "corridor": corridor_data,
        "combined_lines": all_lines,
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_update_transfer_corridor(request):
    """
    Actualiza un pasillo de correspondencia (waypoints, snap/autoalineado a 0°/45°/90°,
    estado en construcción/operativo) o alinea todos los pasillos existentes (align_all=True).
    """
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    snap_mode = str(payload.get("snap_mode") or "octilinear").strip().lower()
    ex_corrs = get_cached_transfer_corridors()

    if payload.get("align_all"):
        station_ids = set()
        for c in ex_corrs:
            s1 = c.get("station1_id") or c.get("from_station_id")
            s2 = c.get("station2_id") or c.get("to_station_id")
            if s1:
                station_ids.add(int(s1))
            if s2:
                station_ids.add(int(s2))
        stations_map = Station.objects.in_bulk(list(station_ids))
        updated_count = 0
        for c in ex_corrs:
            s1_id = c.get("station1_id") or c.get("from_station_id")
            s2_id = c.get("station2_id") or c.get("to_station_id")
            st1 = stations_map.get(int(s1_id)) if s1_id else None
            st2 = stations_map.get(int(s2_id)) if s2_id else None
            if not st1 or not st2:
                continue
            wps = compute_corridor_snapped_waypoints([st1.x, st1.y], [st2.x, st2.y], mode=snap_mode)
            c["waypoints"] = wps
            dist_px = _polyline_length_px([[st1.x, st1.y], *wps, [st2.x, st2.y]])
            dist_m = max(30.0, round(dist_px * 18.5, 1))
            c["distance_m"] = dist_m
            c["distance_meters"] = dist_m
            c["walking_minutes"] = max(1, round(dist_m / 75.0))
            if not c.get("status"):
                c["status"] = "operational"
            updated_count += 1
        set_cached_transfer_corridors(ex_corrs)
        export_user_network_layer()
        return JsonResponse({
            "ok": True,
            "updated_count": updated_count,
            "transfer_corridors": ex_corrs,
        })

    corr_id = payload.get("corridor_id") or payload.get("id")
    st1_id = (
        payload.get("station_id")
        or payload.get("station_id_1")
        or payload.get("station1_id")
        or payload.get("from_station_id")
    )
    st2_id = (
        payload.get("station_id_2")
        or payload.get("station2_id")
        or payload.get("to_station_id")
    )
    if not corr_id and st1_id and st2_id:
        sid1, sid2 = int(st1_id), int(st2_id)
        corr_id = f"corridor-{min(sid1, sid2)}-{max(sid1, sid2)}"

    target = next((c for c in ex_corrs if c.get("id") == corr_id), None)
    if not target:
        return JsonResponse({"error": "Pasillo de correspondencia no encontrado."}, status=404)

    if "status" in payload and payload["status"] is not None:
        new_status = str(payload["status"]).strip()
        if new_status not in VALID_CORRIDOR_STATUSES:
            return JsonResponse({"error": f"Estado de pasillo inválido: {new_status}"}, status=400)
        target["status"] = new_status
    elif not target.get("status"):
        target["status"] = "operational"

    s1_id = target.get("station1_id") or target.get("from_station_id")
    s2_id = target.get("station2_id") or target.get("to_station_id")
    st1 = Station.objects.filter(id=int(s1_id)).first() if s1_id else None
    st2 = Station.objects.filter(id=int(s2_id)).first() if s2_id else None

    waypoints_changed = False
    if payload.get("snap") and st1 and st2:
        target["waypoints"] = compute_corridor_snapped_waypoints([st1.x, st1.y], [st2.x, st2.y], mode=snap_mode)
        waypoints_changed = True
    elif "waypoints" in payload and isinstance(payload["waypoints"], list):
        target["waypoints"] = _sanitize_corridor_waypoints(payload["waypoints"])
        waypoints_changed = True

    if waypoints_changed and st1 and st2:
        dist_px = _polyline_length_px([[st1.x, st1.y], *(target.get("waypoints") or []), [st2.x, st2.y]])
        dist_m = max(30.0, round(dist_px * 18.5, 1))
        target["distance_m"] = dist_m
        target["distance_meters"] = dist_m
        target["walking_minutes"] = max(1, round(dist_m / 75.0))

    set_cached_transfer_corridors(ex_corrs)
    export_user_network_layer()
    return JsonResponse({"ok": True, "corridor": target})


@csrf_exempt
@require_http_methods(["POST"])
def api_delete_transfer_corridor(request):
    """
    Elimina un pasillo de correspondencia peatonal.
    """
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    corr_id = payload.get("corridor_id") or payload.get("id")
    st1_id = (
        payload.get("station_id")
        or payload.get("station_id_1")
        or payload.get("station1_id")
        or payload.get("from_station_id")
    )
    st2_id = (
        payload.get("station_id_2")
        or payload.get("station2_id")
        or payload.get("to_station_id")
    )

    ex_corrs = get_cached_transfer_corridors()
    if corr_id:
        ex_corrs = [c for c in ex_corrs if c.get("id") != corr_id]
    elif st1_id and st2_id:
        sid1, sid2 = int(st1_id), int(st2_id)
        target_id = f"corridor-{min(sid1, sid2)}-{max(sid1, sid2)}"
        ex_corrs = [c for c in ex_corrs if c.get("id") != target_id]
    set_cached_transfer_corridors(ex_corrs)

    export_user_network_layer()
    return JsonResponse({"ok": True, "deleted": True})


@csrf_exempt
@require_http_methods(["POST"])
def api_manage_brt_branch(request):
    """
    Gestiona terminales ramal y extensiones ramificadas EXCLUSIVAMENTE para sistemas BRT
    (network_type == 'bus_articulado'). Permite crear ramales multidireccionales (Norte,
    Oriente, Sur, Poniente, etc.), marcar/desmarcar terminales ramal y eliminar ramales.
    """
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    line_code = str(payload.get("line_code") or "").strip().upper()
    line = TransitLine.objects.filter(code__iexact=line_code).first()
    if not line:
        return JsonResponse({"error": f"La línea '{line_code}' no existe."}, status=400)

    if line.network_type != "bus_articulado":
        return JsonResponse({
            "error": "Los ramales y terminales ramal solo están disponibles para sistemas BRT (Autobuses Articulados)."
        }, status=400)

    action = str(payload.get("action") or "create_branch").strip().lower()
    geom = dict(line.custom_geometry) if isinstance(line.custom_geometry, dict) else {}
    brt_branches = dict(geom.get("brt_branches") or {})
    brt_terminals = [int(x) for x in (geom.get("brt_branch_terminals") or []) if str(x).isdigit()]

    if action == "toggle_branch_terminal":
        st_id = payload.get("station_id")
        if not st_id:
            return JsonResponse({"error": "Se requiere 'station_id'."}, status=400)
        st = Station.objects.filter(id=int(st_id)).first()
        if not st:
            return JsonResponse({"error": "La estación no existe."}, status=400)
        if st.id in brt_terminals:
            brt_terminals = [x for x in brt_terminals if x != st.id]
            is_branch_term = False
        else:
            brt_terminals.append(st.id)
            is_branch_term = True
        geom["brt_branch_terminals"] = brt_terminals
        geom["brt_branches"] = brt_branches
        line.custom_geometry = geom
        line.is_custom_modified = True
        line.save(update_fields=["custom_geometry", "is_custom_modified"])
        export_user_network_layer()
        return JsonResponse({
            "ok": True,
            "line_code": line.code,
            "station_id": st.id,
            "is_branch_terminal": is_branch_term,
            "custom_geometry": line.custom_geometry,
        })

    if action == "delete_branch":
        branch_code = str(payload.get("branch_code") or payload.get("branch") or "").strip()
        if not branch_code or branch_code == "main":
            return JsonResponse({"error": "No se puede eliminar la rama principal 'main'."}, status=400)
        with transaction.atomic():
            LineStation.objects.filter(line=line, branch=branch_code).delete()
            brt_branches.pop(branch_code, None)
            geom["brt_branches"] = brt_branches
            geom["brt_branch_terminals"] = brt_terminals
            line.custom_geometry = geom
            line.declared_stations_count = LineStation.objects.filter(line=line).count()
            line.operational_stations_count = LineStation.objects.filter(line=line, segment_status="operational").count()
            line.is_custom_modified = True
            line.save(update_fields=["custom_geometry", "declared_stations_count", "operational_stations_count", "is_custom_modified"])
        export_user_network_layer()
        return JsonResponse({
            "ok": True,
            "deleted_branch": branch_code,
            "line_code": line.code,
            "custom_geometry": line.custom_geometry,
        })

    # action == "create_branch"
    hub_id = payload.get("hub_station_id") or payload.get("terminal_station_id") or payload.get("station_id")
    if not hub_id:
        return JsonResponse({"error": "Se requiere 'hub_station_id' para iniciar el ramal BRT."}, status=400)
    hub_st = Station.objects.filter(id=int(hub_id)).first()
    if not hub_st:
        return JsonResponse({"error": "La estación terminal ramal no existe."}, status=400)

    direction = str(payload.get("direction") or "").strip()
    raw_label = str(payload.get("branch_label") or payload.get("label") or "").strip()
    if not raw_label:
        raw_label = f"Ramal {direction}" if direction else f"Ramal {len(brt_branches) + 1}"

    import re
    slug_base = re.sub(r"[^a-z0-9]+", "_", raw_label.lower()).strip("_") or f"ramal_{len(brt_branches) + 1}"
    if slug_base == "main":
        slug_base = "ramal_ext"
    branch_code = slug_base[:36]
    suffix = 2
    while branch_code in brt_branches or LineStation.objects.filter(line=line, branch=branch_code).exists():
        branch_code = f"{slug_base[:32]}_{suffix}"
        suffix += 1

    ext_station = None
    ext_station_id = payload.get("extension_station_id")
    new_st_payload = payload.get("new_station")

    with transaction.atomic():
        # Asegurar que el hub pertenezca al sistema BRT (en 'main' si aún no estaba)
        if not LineStation.objects.filter(line=line, station=hub_st).exists():
            last_main = LineStation.objects.filter(line=line, branch="main").order_by("-sequence").values_list("sequence", flat=True).first()
            LineStation.objects.create(
                line=line,
                station=hub_st,
                sequence=(last_main + 1) if last_main is not None else 0,
                branch="main",
                segment_infrastructure=hub_st.infrastructure_type,
                segment_status=hub_st.operational_status,
                depth_meters=hub_st.depth_meters,
            )

        # Crear punto de partida (seq=0) en el nuevo ramal
        LineStation.objects.create(
            line=line,
            station=hub_st,
            sequence=0,
            branch=branch_code,
            segment_infrastructure=hub_st.infrastructure_type,
            segment_status=hub_st.operational_status,
            depth_meters=hub_st.depth_meters,
            waypoints=[],
        )

        if ext_station_id:
            ext_station = Station.objects.filter(id=int(ext_station_id)).first()
        elif isinstance(new_st_payload, dict) and str(new_st_payload.get("name") or "").strip():
            nx = float(new_st_payload.get("x", hub_st.x + 120.0))
            ny = float(new_st_payload.get("y", hub_st.y))
            nlat, nlng = xy_to_latlng(nx, ny)
            ext_station = Station.objects.create(
                code=f"estacion-brt-{uuid.uuid4().hex[:8]}",
                name=str(new_st_payload["name"]).strip(),
                x=round(nx, 1),
                y=round(ny, 1),
                lat=round(nlat, 6),
                lng=round(nlng, 6),
                infrastructure_type=str(new_st_payload.get("infrastructure_type", "superficial")),
                operational_status="operational",
                platform_type="brt_central",
                is_user_created=True,
            )

        if ext_station and ext_station.id != hub_st.id:
            LineStation.objects.create(
                line=line,
                station=ext_station,
                sequence=1,
                branch=branch_code,
                segment_infrastructure=ext_station.infrastructure_type,
                segment_status=ext_station.operational_status,
                depth_meters=ext_station.depth_meters,
                waypoints=[],
            )

        if hub_st.id not in brt_terminals:
            brt_terminals.append(hub_st.id)

        brt_branches[branch_code] = {
            "code": branch_code,
            "label": raw_label,
            "direction": direction or raw_label,
            "hub_station_id": hub_st.id,
            "hub_station_name": hub_st.name,
            "terminal_station_id": ext_station.id if ext_station else hub_st.id,
        }
        geom["brt_branches"] = brt_branches
        geom["brt_branch_terminals"] = brt_terminals
        line.custom_geometry = geom
        line.declared_stations_count = LineStation.objects.filter(line=line).count()
        line.operational_stations_count = LineStation.objects.filter(line=line, segment_status="operational").count()
        line.is_custom_modified = True
        line.save(update_fields=["custom_geometry", "declared_stations_count", "operational_stations_count", "is_custom_modified"])

    export_user_network_layer()
    return JsonResponse({
        "ok": True,
        "line_code": line.code,
        "branch_code": branch_code,
        "branch": brt_branches[branch_code],
        "extension_station_id": ext_station.id if ext_station else None,
        "custom_geometry": line.custom_geometry,
    })


DEMAND_SCENARIO_MULTIPLIERS = {
    "auto": 1.12,
    "morning_peak": 1.24,
    "midday": 0.78,
    "evening_peak": 1.26,
    "surge": 1.38,
}


@csrf_exempt
@require_http_methods(["POST"])
def api_dispatch_reinforcement_trains(request, line_code):
    """
    Despacha trenes o unidades BRT de refuerzo en vacío hacia una línea para mitigar
    exceso de pasajeros / saturación de andenes, ajustando frecuencia y resolviendo alertas de crowding.
    """
    line = get_object_or_404(TransitLine, code=line_code)
    try:
        payload = json.loads(request.body.decode("utf-8") or "{}")
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    if line.status == "suspended" or line.operational_stations_count < 2:
        return JsonResponse({
            "error": f"La Línea {line.code} no está operativa para recibir trenes de refuerzo."
        }, status=400)

    try:
        extra_trains = max(1, min(8, int(payload.get("extra_trains", 2))))
    except (ValueError, TypeError):
        return JsonResponse({"error": "extra_trains debe ser un entero entre 1 y 8."}, status=400)

    lines_all = list(TransitLine.objects.prefetch_related("line_stations__station").all())
    summary = get_network_ridership_summary(lines_all)
    m = summary["by_line"].get(line.code, {})
    base_freq = max(60, int(line.frequency_seconds or 180))
    op_st = max(2, int(line.operational_stations_count or 20))
    base_fleet = 24 if line.code == "A" else max(4, int(round((op_st * 42) / base_freq)))
    scale_factor = (base_fleet + extra_trains) / float(base_fleet)
    effective_freq = max(55, int(round(base_freq / scale_factor)))
    base_peak_occ = int(m.get("peak_occupancy_pct") or line.current_occupancy_pct or 75)
    projected_occ = max(35, min(110, int(round(base_peak_occ / scale_factor))))
    unit_cap = int(m.get("unit_capacity") or (240 if line.network_type == "bus_articulado" else 1260))

    resolve_crowding = bool(payload.get("resolve_crowding", True))
    resolved_count = 0
    if resolve_crowding:
        crowding_qs = OperationalAlert.objects.filter(line=line, category="crowding", is_active=True)
        resolved_count = crowding_qs.update(
            is_active=False,
            severity="resolved",
            resolved_at=timezone.now(),
        )

    st_id = payload.get("station_id")
    st_obj = Station.objects.filter(id=int(st_id)).first() if st_id else None
    if not st_obj:
        first_ls = line.line_stations.select_related("station").order_by("sequence").first()
        st_obj = first_ls.station if first_ls else None

    unit_word = "autobuses biarticulados" if line.network_type == "bus_articulado" else "trenes"
    alert_record = OperationalAlert.objects.create(
        title=f"Línea {line.code}: Despacho de +{extra_trains} {unit_word} de refuerzo",
        description=(
            f"Inyección de flota desde cocheras hacia {st_obj.name if st_obj else line.route_title}. "
            f"Intervalo ajustado de {base_freq}s a {effective_freq}s · Ocupación proyectada {projected_occ}%."
        ),
        severity="info",
        category="crowding",
        line=line,
        station=st_obj,
        speed_factor=1.0,
        delay_seconds=0,
        is_active=True,
    )

    return JsonResponse({
        "ok": True,
        "line_code": line.code,
        "extra_trains": extra_trains,
        "base_frequency_seconds": base_freq,
        "effective_frequency_seconds": effective_freq,
        "projected_occupancy_pct": projected_occ,
        "unit_capacity": unit_cap,
        "resolved_alerts_count": resolved_count,
        "alert_id": alert_record.id,
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_auto_dispatch_demand(request):
    """
    Evalúa la demanda por escenario horario sobre las 34 líneas, genera alertas por
    exceso de pasajeros (>= 95% ocupación) y calcula/envía refuerzos necesarios.
    """
    try:
        payload = json.loads(request.body.decode("utf-8") or "{}")
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    scenario = str(payload.get("scenario") or "auto").strip().lower()
    if scenario not in DEMAND_SCENARIO_MULTIPLIERS:
        return JsonResponse({"error": f"Escenario de demanda inválido: {scenario}"}, status=400)

    mult = DEMAND_SCENARIO_MULTIPLIERS[scenario]
    should_dispatch = bool(payload.get("dispatch", True))

    lines_all = list(TransitLine.objects.prefetch_related("line_stations__station").all())
    summary = get_network_ridership_summary(lines_all)

    dispatches = []
    alerts_created = []
    overcrowded_count = 0

    for ln in lines_all:
        if ln.status in ("construction", "suspended") or ln.operational_stations_count < 2:
            continue
        m = summary["by_line"].get(ln.code, {})
        base_pphpd = int(m.get("peak_hour_pphpd") or 0)
        cap_pphpd = max(1, int(m.get("hourly_capacity_pphpd") or 1))
        demand_pphpd = int(round(base_pphpd * mult))
        occ_pct = int(round((demand_pphpd / cap_pphpd) * 100.0))

        if occ_pct >= 95:
            overcrowded_count += 1
            op_st = max(2, int(ln.operational_stations_count or 20))
            base_freq = max(60, int(ln.frequency_seconds or 180))
            base_fleet = 24 if ln.code == "A" else max(4, int(round((op_st * 42) / base_freq)))
            needed_ratio = max(0.0, (demand_pphpd / (cap_pphpd * 0.85)) - 1.0)
            extra_trains = max(1, min(8, int(math.ceil(base_fleet * needed_ratio))))

            # Nodo de transbordo principal en la línea para localizar la alerta
            hotspot_ls = (
                ln.line_stations.select_related("station")
                .filter(segment_status="operational")
                .order_by("-station__is_transfer", "sequence")
                .first()
            )
            hotspot_st = hotspot_ls.station if hotspot_ls else None

            if not should_dispatch:
                al = OperationalAlert.objects.create(
                    title=f"Línea {ln.code} ({hotspot_st.name if hotspot_st else ln.name}): Exceso de pasajeros ({occ_pct}%)",
                    description=(
                        f"Demanda de {demand_pphpd:,} pax/h-sentido supera capacidad ({cap_pphpd:,}). "
                        f"Se recomienda enviar +{extra_trains} unidades de refuerzo."
                    ),
                    severity="critical" if occ_pct >= 106 else "warning",
                    category="crowding",
                    line=ln,
                    station=hotspot_st,
                    speed_factor=0.78 if occ_pct >= 106 else 0.88,
                    delay_seconds=35 if occ_pct >= 106 else 18,
                    is_active=True,
                )
                alerts_created.append({"id": al.id, "line_code": ln.code, "occupancy_pct": occ_pct})
            else:
                scale_factor = (base_fleet + extra_trains) / float(base_fleet)
                mitigated_occ = max(40, int(round(occ_pct / scale_factor)))
                dispatches.append({
                    "line_code": ln.code,
                    "station_id": hotspot_st.id if hotspot_st else None,
                    "station_name": hotspot_st.name if hotspot_st else ln.route_title,
                    "demand_pphpd": demand_pphpd,
                    "capacity_pphpd": cap_pphpd,
                    "initial_occupancy_pct": occ_pct,
                    "extra_trains": extra_trains,
                    "mitigated_occupancy_pct": mitigated_occ,
                })

    return JsonResponse({
        "ok": True,
        "scenario": scenario,
        "multiplier": mult,
        "overcrowded_count": overcrowded_count,
        "dispatches": dispatches,
        "alerts_created": alerts_created,
    })


@csrf_exempt
@require_http_methods(["POST"])
def api_circularize_line(request, line_code):
    """
    Proyecta las estaciones principales de una línea sobre una circunferencia perfecta
    (estilo Metro de Moscú / Línea Koltsevaya) sin alterar el orden ni secuencia de paradas.
    """
    from .circular_layout import circularize_circular_line

    line = get_object_or_404(TransitLine, code=line_code)
    try:
        payload = json.loads(request.body.decode("utf-8") or "{}")
    except json.JSONDecodeError:
        return JsonResponse({"error": "JSON inválido"}, status=400)

    target_radius = payload.get("target_radius")
    if target_radius is not None:
        try:
            target_radius = float(target_radius)
            if target_radius < 100.0 or target_radius > 5000.0:
                return JsonResponse({"error": "target_radius debe estar entre 100 y 5000 px."}, status=400)
        except (TypeError, ValueError):
            return JsonResponse({"error": "target_radius inválido."}, status=400)

    morph_neighbors = bool(payload.get("morph_neighbors", True))
    adapt_branches = bool(payload.get("adapt_branches", True))
    rectify_interior = bool(payload.get("rectify_interior", True))
    expand_ring = bool(payload.get("expand_ring", True))
    center_param = payload.get("center")
    center_tuple = None
    if isinstance(center_param, (list, tuple)) and len(center_param) >= 2:
        try:
            center_tuple = (float(center_param[0]), float(center_param[1]))
        except (TypeError, ValueError):
            return JsonResponse({"error": "center inválido."}, status=400)

    try:
        res = circularize_circular_line(
            line,
            target_radius=target_radius,
            center=center_tuple,
            morph_neighbors=morph_neighbors,
            adapt_branches=adapt_branches,
            rectify_interior=rectify_interior,
            expand_ring=expand_ring,
            persist=True,
            mark_custom_modified=True,
        )
    except ValueError as exc:
        return JsonResponse({"error": str(exc)}, status=400)

    export_user_network_layer()
    return JsonResponse({"ok": True, **res})

