"""
Módulo de Análisis y Métricas de Flujo Anual de Usuarios (SMyT).
Calcula la demanda real registrada vs. la proyección demográfica aproximada
para una megalópolis con una población de 35 millones de habitantes, considerando
la estructura espacial del trazado:
- 65% dentro del Circuito Periférico (Línea A: Núcleo CBD + Ciudad Consolidada)
- 35% en la Periferia Metropolitana (Periferia Interior + Periferia Exterior)

Modelo de Demanda Metropolitano:
- Población del área metropolitana: 35,000,000 habitantes.
- Tasa de generación de viajes masivos: 130 viajes/persona/año (~4,550 millones/año potenciales).
- Reparto modal estructural:
  * Red de Metro (22 convencionales + 7 alimentadoras): ~78% de cuota.
  * Red de Autobuses Articulados (BRT Sistemas 1-5): ~22% de cuota.
"""

import math
from typing import Dict, Any, List, Optional, Tuple


METROPOLITAN_POPULATION = 35_000_000
ANNUAL_TRIPS_PER_CAPITA = 130.0
TOTAL_SYSTEM_ANNUAL_DEMAND_MILLIONS = (METROPOLITAN_POPULATION * ANNUAL_TRIPS_PER_CAPITA) / 1_000_000.0  # 4,550 M

# Centro cartográfico y escala de Ciudad de Ámbaro (coherente con red_metro.json)
ORIGIN_X = 2120.0
ORIGIN_Y = 1860.0
SVG_UNITS_PER_KM = 54.0
DEFAULT_RING_RX = 1116.0
DEFAULT_RING_RY = 957.0

ZONE_DEFINITIONS = [
    {
        "key": "core_cbd",
        "label": "Núcleo Central / CBD (Interior Circuito)",
        "group": "inside_ring",
        "share": 0.24,
        "attraction_weight": 1.45,
        "target_stations_full": 160,
        "trip_desc": "Viajes intra-núcleo, financieros y transbordos multi-línea de alta densidad",
    },
    {
        "key": "inner_city",
        "label": "Ciudad Consolidada (Interior Circuito)",
        "group": "inside_ring",
        "share": 0.41,
        "attraction_weight": 1.10,
        "target_stations_full": 340,
        "trip_desc": "Corredores habitacionales y comerciales densos dentro del Anillo A",
    },
    {
        "key": "inner_periphery",
        "label": "Periferia Metropolitana Interior",
        "group": "periphery",
        "share": 0.22,
        "attraction_weight": 0.85,
        "target_stations_full": 220,
        "trip_desc": "Flujos pendulares casa-trabajo hacia el Circuito Periférico y el centro",
    },
    {
        "key": "outer_periphery",
        "label": "Periferia Exterior y Subcentros",
        "group": "periphery",
        "share": 0.13,
        "attraction_weight": 0.60,
        "target_stations_full": 140,
        "trip_desc": "Alimentación regional de largo recorrido hacia terminales de enlace",
    },
]

ZONE_ATTRACTION_WEIGHTS = {z["key"]: z["attraction_weight"] for z in ZONE_DEFINITIONS}
ZONE_ATTRACTION_WEIGHTS["ring"] = 1.25


def _get_val(obj, attr: str, default=None):
    """Extrae un valor de forma agnóstica de una instancia Django o un diccionario."""
    if hasattr(obj, attr):
        val = getattr(obj, attr)
        return val if val is not None else default
    elif isinstance(obj, dict):
        return obj.get(attr, default)
    return default


def _iter_line_stops_raw(line) -> List[Any]:
    """Obtiene los tramos/paradas de la línea desde caché prefetched o dict sin disparar queries extra."""
    if isinstance(line, dict):
        return list(line.get("stops") or [])
    if hasattr(line, "_prefetched_objects_cache") and "line_stations" in line._prefetched_objects_cache:
        return list(line._prefetched_objects_cache["line_stations"])
    if hasattr(line, "line_stations"):
        try:
            return list(line.line_stations.all())
        except Exception:
            return []
    return []


def _extract_stop_coords_and_flags(stop) -> Tuple[Optional[int], float, float, str, bool]:
    """Devuelve (station_id, x, y, segment_status, is_transfer) de un LineStation o dict."""
    if isinstance(stop, dict):
        return (
            stop.get("station_id"),
            float(stop.get("x", ORIGIN_X)),
            float(stop.get("y", ORIGIN_Y)),
            str(stop.get("segment_status", "operational")),
            bool(stop.get("is_transfer", False)),
        )
    st = getattr(stop, "station", None)
    x = float(getattr(st, "x", ORIGIN_X)) if st else ORIGIN_X
    y = float(getattr(st, "y", ORIGIN_Y)) if st else ORIGIN_Y
    st_id = getattr(stop, "station_id", getattr(st, "id", None))
    is_xfer = bool(getattr(st, "is_transfer", False)) if st else False
    seg_status = str(getattr(stop, "segment_status", "operational"))
    return st_id, x, y, seg_status, is_xfer


def _extract_ring_polygon(lines_iterable) -> Tuple[Optional[List[Tuple[float, float]]], set]:
    """Extrae las coordenadas del polígono de Línea A (Circuito Periférico) y los IDs de sus estaciones."""
    for ln in lines_iterable:
        if str(_get_val(ln, "code", "")).upper() == "A":
            stops = _iter_line_stops_raw(ln)
            if len(stops) >= 12:
                poly: List[Tuple[float, float]] = []
                ids = set()
                for sp in stops:
                    st_id, x, y, _, _ = _extract_stop_coords_and_flags(sp)
                    poly.append((x, y))
                    if st_id is not None:
                        ids.add(st_id)
                return poly, ids
    return None, set()


def _point_in_ring(x: float, y: float, ring_poly: Optional[List[Tuple[float, float]]]) -> bool:
    """Determina si (x, y) está dentro del Circuito Periférico (polígono Línea A o elipse base)."""
    if ring_poly and len(ring_poly) >= 3:
        inside = False
        j = len(ring_poly) - 1
        for i in range(len(ring_poly)):
            xi, yi = ring_poly[i]
            xj, yj = ring_poly[j]
            if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-9) + xi):
                inside = not inside
            j = i
        return inside
    nx = (x - ORIGIN_X) / DEFAULT_RING_RX
    ny = (y - ORIGIN_Y) / DEFAULT_RING_RY
    return (nx * nx + ny * ny) <= 1.0


def classify_station_zone(
    x: float,
    y: float,
    ring_poly: Optional[List[Tuple[float, float]]] = None,
    is_on_ring: bool = False,
) -> str:
    """
    Clasifica una estación en una de las zonas urbanas/periféricas de la ciudad:
    - 'ring': Sobre el Circuito Periférico (Línea A)
    - 'core_cbd': Núcleo Central (r <= 9 km dentro del circuito)
    - 'inner_city': Ciudad Consolidada (dentro del circuito, r > 9 km)
    - 'inner_periphery': Periferia Metropolitana Interior (fuera del circuito, r <= 28 km)
    - 'outer_periphery': Periferia Exterior / Subcentros (fuera del circuito, r > 28 km)
    """
    if is_on_ring:
        return "ring"
    dist_km = math.hypot(x - ORIGIN_X, y - ORIGIN_Y) / SVG_UNITS_PER_KM
    if _point_in_ring(x, y, ring_poly):
        return "core_cbd" if dist_km <= 9.0 else "inner_city"
    return "inner_periphery" if dist_km <= 28.0 else "outer_periphery"


def analyze_line_spatial_profile(
    line,
    ring_poly: Optional[List[Tuple[float, float]]] = None,
    ring_station_ids: Optional[set] = None,
) -> Dict[str, Any]:
    """Analiza qué zonas atraviesa una línea, su rol urbano y patrón de viajes."""
    code = str(_get_val(line, "code", "L"))
    net_type = str(_get_val(line, "network_type", "metro"))
    subtype = str(_get_val(line, "line_subtype", "convencional"))
    is_circular = bool(_get_val(line, "is_circular", False))
    stops = _iter_line_stops_raw(line)
    ring_ids = ring_station_ids or set()

    counts = {
        "core_cbd": 0,
        "inner_city": 0,
        "ring": 0,
        "inner_periphery": 0,
        "outer_periphery": 0,
        "transfers": 0,
    }
    radii_km: List[float] = []
    op_stops = 0

    for sp in stops:
        st_id, x, y, seg_status, is_xfer = _extract_stop_coords_and_flags(sp)
        if seg_status in ("closed_permanent", "construction"):
            continue
        op_stops += 1
        on_ring = (code.upper() == "A") or (st_id in ring_ids)
        z = classify_station_zone(x, y, ring_poly=ring_poly, is_on_ring=on_ring)
        counts[z] += 1
        if is_xfer:
            counts["transfers"] += 1
        radii_km.append(math.hypot(x - ORIGIN_X, y - ORIGIN_Y) / SVG_UNITS_PER_KM)

    avg_r_km = round(sum(radii_km) / len(radii_km), 1) if radii_km else 12.0
    inside_cnt = counts["core_cbd"] + counts["inner_city"]
    periph_cnt = counts["inner_periphery"] + counts["outer_periphery"]

    if is_circular or code.upper() == "A":
        zone_role = "Anillo Distribuidor Periférico"
        trip_profile = "Circunvalación e interconexión de 26 nodos radiales y periféricos"
        dir_split = 0.52
    elif periph_cnt > 0 and inside_cnt > 0:
        if net_type == "bus_articulado":
            zone_role = "Troncal BRT Periferia ↔ Ciudad"
            trip_profile = "Alimentación y enlace directo desde periferia hacia el interior"
        else:
            zone_role = "Radial Periferia ↔ Centro"
            trip_profile = "Flujo pendular intenso periferia–centro en horas punta"
        dir_split = 0.68
    elif periph_cnt > 0 and inside_cnt == 0:
        zone_role = "Alimentadora / Corredor Periférico"
        trip_profile = "Captación en periferia exterior hacia enlaces del Circuito A"
        dir_split = 0.68
    else:
        if net_type == "bus_articulado":
            zone_role = "Corredor BRT Urbano Interior"
            trip_profile = "Distribución superficial complementaria dentro del Circuito"
        elif counts["core_cbd"] >= max(3, inside_cnt // 3):
            zone_role = "Troncal Diametral Núcleo CBD"
            trip_profile = "Alta rotación centro–ciudad consolidada y múltiples transbordos"
        else:
            zone_role = "Troncal Urbana Consolidada"
            trip_profile = "Viajes metropolitanos internos entre distritos consolidados"
        dir_split = 0.56

    if subtype == "alimentadora" and code.upper() != "A" and periph_cnt == 0:
        zone_role = "Alimentadora Troncal Urbana"

    return {
        "spatial_counts": counts,
        "operational_stops_analyzed": op_stops,
        "avg_radius_km": avg_r_km,
        "zone_role": zone_role,
        "trip_profile": trip_profile,
        "dir_split": dir_split,
        "inside_count": inside_cnt,
        "ring_count": counts["ring"],
        "periphery_count": periph_cnt,
    }


def _unit_capacity_for_line(line) -> int:
    code = str(_get_val(line, "code", "")).upper()
    net_type = str(_get_val(line, "network_type", "metro"))
    if net_type == "bus_articulado":
        return 240
    if code == "A":
        return 1650
    return 1260


def compute_line_capacity_and_load(
    line,
    annual_m: float,
    spatial_profile: Dict[str, Any],
) -> Dict[str, Any]:
    """Calcula la demanda en hora punta (pphpd), oferta horaria, ocupación y trenes extra recomendados."""
    code = str(_get_val(line, "code", "L")).upper()
    status = str(_get_val(line, "status", "operational"))
    op_count = int(_get_val(line, "operational_stations_count", 0) or 0)
    freq_sec = int(_get_val(line, "frequency_seconds", 180) or 180)
    prem_freq = _get_val(line, "premium_frequency_seconds", None)
    unit_cap = _unit_capacity_for_line(line)

    base_cap_pphpd = int(round((3600.0 / max(60, freq_sec)) * unit_cap))
    prem_bonus = int(round((3600.0 / max(60, int(prem_freq))) * 1100)) if prem_freq else 0
    hourly_capacity = max(1, base_cap_pphpd + prem_bonus)

    if status in ("construction", "suspended") or op_count < 2 or annual_m <= 0.0:
        return {
            "unit_capacity": unit_cap,
            "daily_passengers_weekday": 0,
            "peak_hour_pphpd": 0,
            "hourly_capacity_pphpd": hourly_capacity,
            "peak_occupancy_pct": 0,
            "base_occupancy_pct": 0,
            "recommended_extra_trains": 0,
        }

    daily_pax = int(round((annual_m * 1_000_000.0) / 300.0))
    dir_split = float(spatial_profile.get("dir_split", 0.58))
    # Factor de tramo máximo cargado (MLS) respecto a abordajes en hora punta (más alto en troncales radiales/CBD)
    is_ring = bool(_get_val(line, "is_circular", False)) or code == "A"
    mls_ratio = 0.42 if is_ring else 0.72
    peak_hour_pphpd = int(round(daily_pax * 0.125 * dir_split * mls_ratio))
    peak_occ = int(round((peak_hour_pphpd / hourly_capacity) * 100.0))
    peak_occ = max(35, min(118, peak_occ))
    base_occ = max(34, min(95, int(round(peak_occ * 0.84))))

    extra_trains = 0
    if peak_occ > 88:
        base_fleet = max(4, int(round((op_count * 42) / max(60, freq_sec))))
        if code == "A":
            base_fleet = 24
        needed_ratio = (peak_hour_pphpd / (hourly_capacity * 0.85)) - 1.0
        extra_trains = max(1, min(8, int(math.ceil(base_fleet * max(0.0, needed_ratio)))))

    return {
        "unit_capacity": unit_cap,
        "daily_passengers_weekday": daily_pax,
        "peak_hour_pphpd": peak_hour_pphpd,
        "hourly_capacity_pphpd": hourly_capacity,
        "peak_occupancy_pct": peak_occ,
        "base_occupancy_pct": base_occ,
        "recommended_extra_trains": extra_trains,
    }


def _line_gravity_weight(line, spatial_profile: Dict[str, Any]) -> float:
    """Peso gravitacional realista de captación de demanda según zonas, transbordos, longitud y frecuencia."""
    code = str(_get_val(line, "code", "L")).upper()
    net_type = str(_get_val(line, "network_type", "metro"))
    subtype = str(_get_val(line, "line_subtype", "convencional"))
    length_km = float(_get_val(line, "length_km", 20.0) or 20.0)
    freq_sec = int(_get_val(line, "frequency_seconds", 160) or 160)
    is_circular = bool(_get_val(line, "is_circular", False))
    counts = spatial_profile.get("spatial_counts", {})
    op_stops = spatial_profile.get("operational_stops_analyzed", 0) or int(_get_val(line, "operational_stations_count", 0) or 0)

    total_z = counts.get("core_cbd", 0) + counts.get("inner_city", 0) + counts.get("ring", 0) + counts.get("inner_periphery", 0) + counts.get("outer_periphery", 0)
    if op_stops > 0 and total_z > 0:
        avg_zone_weight = sum(counts.get(k, 0) * w for k, w in ZONE_ATTRACTION_WEIGHTS.items()) / float(total_z)
        zone_score = avg_zone_weight * (float(op_stops) ** 0.56)
    else:
        zone_score = (max(1, op_stops) ** 0.56) * (0.95 if net_type == "metro" else 0.70)

    xfer_bonus = 1.0 + 0.032 * min(24, counts.get("transfers", 0))
    if net_type == "bus_articulado":
        mode_factor = 0.28
    elif is_circular or code == "A":
        mode_factor = 0.85
    elif subtype == "alimentadora":
        mode_factor = 0.82
    else:
        mode_factor = 1.0

    len_factor = max(0.70, (length_km / 30.0) ** 0.25)
    freq_factor = max(0.78, (150.0 / max(60, freq_sec)) ** 0.22)
    return zone_score * xfer_bonus * mode_factor * len_factor * freq_factor


def calibrate_network_ridership(
    lines_iterable=None,
    metro_population: int = METROPOLITAN_POPULATION,
    persist: bool = False,
) -> Dict[str, Dict[str, Any]]:
    """
    Calibra las afluencias anuales y ocupaciones base de todas las líneas de la red
    de forma realista para una ciudad de 35 millones de habitantes (65% dentro del
    Circuito Periférico y 35% en la periferia exterior).
    """
    if lines_iterable is None:
        from .models import TransitLine
        lines_list = list(TransitLine.objects.prefetch_related("line_stations__station").all())
    else:
        lines_list = list(lines_iterable)

    ring_poly, ring_ids = _extract_ring_polygon(lines_list)
    total_target_m = (metro_population * ANNUAL_TRIPS_PER_CAPITA) / 1_000_000.0  # 4,550 M

    profiles: Dict[str, Dict[str, Any]] = {}
    weights: Dict[str, float] = {}
    active_weight_sum = 0.0
    total_all_weight = 0.0

    for ln in lines_list:
        code = str(_get_val(ln, "code", "L"))
        status = str(_get_val(ln, "status", "operational"))
        op_count = int(_get_val(ln, "operational_stations_count", 0) or 0)
        prof = analyze_line_spatial_profile(ln, ring_poly=ring_poly, ring_station_ids=ring_ids)
        profiles[code] = prof

        if status in ("construction", "suspended") or op_count < 2:
            # Demanda latente estimada basada en estaciones declaradas
            decl = int(_get_val(ln, "declared_stations_count", 24) or 24)
            net_type = str(_get_val(ln, "network_type", "metro"))
            latent_w = decl * 0.82 * (0.42 if net_type == "bus_articulado" else 0.92)
            weights[code] = 0.0
            total_all_weight += latent_w
            prof["_latent_w"] = latent_w
        else:
            w = _line_gravity_weight(ln, prof)
            weights[code] = w
            active_weight_sum += w
            total_all_weight += w
            prof["_latent_w"] = 0.0

    # La red actual operativa capta en proporción a las líneas activas sobre el total potencial (cerca de 96-98% en 33/34 líneas)
    effective_target_m = total_target_m * (active_weight_sum / max(1e-6, total_all_weight))
    calibrated: Dict[str, Dict[str, Any]] = {}
    to_update = []

    for ln in lines_list:
        code = str(_get_val(ln, "code", "L"))
        prof = profiles[code]
        w = weights[code]
        if w > 0.0 and active_weight_sum > 0.0:
            annual_m = round(effective_target_m * (w / active_weight_sum), 1)
            latent_m = 0.0
        else:
            annual_m = 0.0
            latent_m = round(total_target_m * (prof["_latent_w"] / max(1e-6, total_all_weight)), 1)

        cap_load = compute_line_capacity_and_load(ln, annual_m, prof)
        occ_pct = cap_load["base_occupancy_pct"]

        calibrated[code] = {
            "annual_ridership_millions": annual_m,
            "latent_annual_ridership_millions": latent_m,
            "current_occupancy_pct": occ_pct,
            "spatial_profile": prof,
            "capacity_and_load": cap_load,
        }

        if persist and hasattr(ln, "annual_ridership_millions"):
            ln.annual_ridership_millions = annual_m
            ln.current_occupancy_pct = occ_pct
            to_update.append(ln)

    if persist and to_update:
        from .models import TransitLine
        TransitLine.objects.bulk_update(to_update, ["annual_ridership_millions", "current_occupancy_pct"])

    return calibrated


def calculate_line_ridership(
    line,
    metro_population: int = METROPOLITAN_POPULATION,
    ring_poly: Optional[List[Tuple[float, float]]] = None,
    ring_station_ids: Optional[set] = None,
) -> Dict[str, Any]:
    """
    Calcula las métricas de afluencia anual para una línea específica, comparando
    el dato real registrado con la proyección basada en una población de 35 millones
    y su cobertura espacial dentro/fuera del Circuito Periférico.
    """
    total_system_demand_m = (metro_population * ANNUAL_TRIPS_PER_CAPITA) / 1_000_000.0

    code = str(_get_val(line, "code", "L"))
    name = str(_get_val(line, "name", "Línea"))
    net_type = str(_get_val(line, "network_type", "metro"))
    subtype = str(_get_val(line, "line_subtype", "convencional"))
    length_km = float(_get_val(line, "length_km", 18.0) or 18.0)
    st_count = int(_get_val(line, "operational_stations_count", 20) or 20)
    freq_sec = int(_get_val(line, "frequency_seconds", 180) or 180)
    status = str(_get_val(line, "status", "operational"))
    raw_real = _get_val(line, "annual_ridership_millions", 150.0)
    real_annual_m = 0.0 if (status in ("construction", "suspended") and float(raw_real or 0) == 0.0) else float(raw_real if raw_real is not None else 150.0)

    # 1. Factor de atracción base según jerarquía del modo
    if net_type == "metro":
        base_weight = 1.0 if subtype == "convencional" else 0.58
    else:
        base_weight = 0.42  # BRT alta capacidad

    # 2. Sensibilidad a longitud y número de estaciones
    length_factor = max(0.5, (length_km / 18.0) ** 0.65)
    station_factor = max(0.5, (max(1, st_count) / 20.0) ** 0.70)

    # 3. Sensibilidad a frecuencia (menor intervalo = mayor capacidad atractiva)
    freq_factor = max(0.6, (180.0 / max(60, freq_sec)) ** 0.35)

    # 4. Bonificación especial por servicio premium (ej. Línea A)
    is_circular = bool(_get_val(line, "is_circular", False))
    circular_bonus = 1.15 if is_circular else 1.0

    raw_weight = base_weight * length_factor * station_factor * freq_factor * circular_bonus

    # Estimación de cuota sobre el sistema de 34 líneas
    line_share = (raw_weight / 34.0) * (0.78 if net_type == "metro" else 0.22) * (34.0 / (29.0 * 0.78 + 5.0 * 0.42))
    projected_annual_m = round(total_system_demand_m * line_share, 2)

    # Ratio real vs proyectado
    ratio = round(real_annual_m / max(1.0, projected_annual_m), 3)

    # Pasajeros promedio en día laboral (asumiendo ~300 días equivalentes anuales)
    daily_passengers = int(round((real_annual_m * 1_000_000.0) / 300.0))
    projected_daily = int(round((projected_annual_m * 1_000_000.0) / 300.0))

    # Hora punta (típicamente 11.5% de la demanda diaria en redes densas)
    peak_hour_passengers = int(round(daily_passengers * 0.115))

    # Densidad de carga (millones de pasajeros por km de línea)
    density_pax_per_km = round(real_annual_m / max(1.0, length_km), 2)

    spatial_profile = analyze_line_spatial_profile(line, ring_poly=ring_poly, ring_station_ids=ring_station_ids)
    cap_load = compute_line_capacity_and_load(line, real_annual_m, spatial_profile)

    latent_m = 0.0
    if status in ("construction", "suspended") or st_count < 2:
        decl = int(_get_val(line, "declared_stations_count", 24) or 24)
        latent_m = round(total_system_demand_m * (decl / 900.0) * (0.42 if net_type == "bus_articulado" else 0.90), 1)

    return {
        "line_code": code,
        "line_name": name,
        "network_type": net_type,
        "line_subtype": subtype,
        "length_km": round(length_km, 2),
        "stations_count": st_count,
        "real_annual_ridership_millions": real_annual_m,
        "projected_annual_ridership_millions": projected_annual_m,
        "real_vs_projected_ratio": ratio,
        "daily_passengers_weekday": daily_passengers,
        "projected_daily_passengers": projected_daily,
        "peak_hour_passengers": peak_hour_passengers,
        "passengers_per_km_millions": density_pax_per_km,
        "modal_share_pct": round((real_annual_m / total_system_demand_m) * 100.0, 2),
        "zone_role": spatial_profile["zone_role"],
        "trip_profile": spatial_profile["trip_profile"],
        "spatial_counts": spatial_profile["spatial_counts"],
        "avg_radius_km": spatial_profile["avg_radius_km"],
        "dir_split": spatial_profile["dir_split"],
        "unit_capacity": cap_load["unit_capacity"],
        "peak_hour_pphpd": cap_load["peak_hour_pphpd"],
        "hourly_capacity_pphpd": cap_load["hourly_capacity_pphpd"],
        "peak_occupancy_pct": cap_load["peak_occupancy_pct"],
        "recommended_extra_trains": cap_load["recommended_extra_trains"],
        "latent_annual_ridership_millions": latent_m,
    }


def get_network_ridership_summary(
    lines_iterable=None,
    metro_population: int = METROPOLITAN_POPULATION,
) -> Dict[str, Any]:
    """
    Genera el balance integral de afluencia para toda la red de metro y autobuses
    articulados, contrastando la demanda total real con la cobertura territorial
    (65% interior Circuito Periférico + 35% periferia exterior) sobre 35M habitantes.
    """
    if lines_iterable is None:
        from .models import TransitLine
        lines_iterable = list(TransitLine.objects.prefetch_related("line_stations__station").all())
    else:
        lines_iterable = list(lines_iterable)

    ring_poly, ring_ids = _extract_ring_polygon(lines_iterable)
    line_metrics = [
        calculate_line_ridership(l, metro_population, ring_poly=ring_poly, ring_station_ids=ring_ids)
        for l in lines_iterable
    ]

    total_real_m = round(sum(m["real_annual_ridership_millions"] for m in line_metrics), 2)
    total_projected_m = round(sum(m["projected_annual_ridership_millions"] for m in line_metrics), 2)
    latent_demand_m = round(sum(m["latent_annual_ridership_millions"] for m in line_metrics), 2)

    metro_real_m = round(sum(m["real_annual_ridership_millions"] for m in line_metrics if m["network_type"] == "metro"), 2)
    brt_real_m = round(sum(m["real_annual_ridership_millions"] for m in line_metrics if m["network_type"] == "bus_articulado"), 2)

    total_daily_passengers = sum(m["daily_passengers_weekday"] for m in line_metrics)
    top_demanded = sorted(line_metrics, key=lambda x: x["real_annual_ridership_millions"], reverse=True)[:5]

    # Cobertura única por zona (evitando contar dos veces estaciones de transbordo)
    unique_zone_stations = {
        "core_cbd": set(),
        "inner_city": set(),
        "inner_periphery": set(),
        "outer_periphery": set(),
        "ring": set(),
    }
    for ln in lines_iterable:
        code = str(_get_val(ln, "code", "L")).upper()
        for sp in _iter_line_stops_raw(ln):
            st_id, x, y, seg_status, _ = _extract_stop_coords_and_flags(sp)
            if seg_status in ("closed_permanent", "construction"):
                continue
            on_ring = (code == "A") or (st_id in ring_ids)
            z = classify_station_zone(x, y, ring_poly=ring_poly, is_on_ring=on_ring)
            unique_zone_stations[z].add(st_id if st_id is not None else (round(x, 1), round(y, 1)))

    # Reparto realista del Anillo Periférico (mitad hacia ciudad consolidada, mitad hacia periferia interior)
    ring_count = len(unique_zone_stations["ring"])
    zone_station_counts = {
        "core_cbd": len(unique_zone_stations["core_cbd"]),
        "inner_city": len(unique_zone_stations["inner_city"]) + ring_count // 2,
        "inner_periphery": len(unique_zone_stations["inner_periphery"]) + (ring_count - ring_count // 2),
        "outer_periphery": len(unique_zone_stations["outer_periphery"]),
    }

    zones_breakdown = []
    inside_pop = 0
    inside_covered_pop = 0
    periph_pop = 0
    periph_covered_pop = 0

    for zdef in ZONE_DEFINITIONS:
        zkey = zdef["key"]
        pop = int(round(metro_population * zdef["share"]))
        st_cnt = zone_station_counts[zkey]
        cov_ratio = min(0.98, round(st_cnt / max(1, zdef["target_stations_full"]), 3))
        if st_cnt > 0:
            # Con la red de alimentadoras y BRT, el área cubierta supera la razón lineal simple
            cov_ratio = min(0.97, max(cov_ratio, round(min(1.0, (st_cnt / zdef["target_stations_full"]) ** 0.72), 3)))
        cov_pct = round(cov_ratio * 100.0, 1)
        covered_pop = int(round(pop * cov_ratio))

        if zdef["group"] == "inside_ring":
            inside_pop += pop
            inside_covered_pop += covered_pop
        else:
            periph_pop += pop
            periph_covered_pop += covered_pop

        zones_breakdown.append({
            "key": zkey,
            "label": zdef["label"],
            "group": zdef["group"],
            "population": pop,
            "population_share_pct": round(zdef["share"] * 100.0, 1),
            "operational_stations": st_cnt,
            "coverage_pct": cov_pct,
            "covered_population": covered_pop,
            "trip_desc": zdef["trip_desc"],
        })

    total_covered_pop = inside_covered_pop + periph_covered_pop
    cov_inside_pct = round((inside_covered_pop / max(1, inside_pop)) * 100.0, 1)
    cov_periph_pct = round((periph_covered_pop / max(1, periph_pop)) * 100.0, 1)
    cov_total_pct = round((total_covered_pop / max(1, metro_population)) * 100.0, 1)

    total_system_demand_m = (metro_population * ANNUAL_TRIPS_PER_CAPITA) / 1_000_000.0
    demand_cov_pct = round(min(100.0, (total_real_m / max(1.0, total_system_demand_m)) * 100.0), 1)

    # Distribución por tipo de viaje según la afluencia real de las líneas
    commuter_m = sum(m["real_annual_ridership_millions"] for m in line_metrics if "Periferia ↔" in m["zone_role"])
    ring_m = sum(m["real_annual_ridership_millions"] for m in line_metrics if "Anillo" in m["zone_role"])
    feeder_m = sum(m["real_annual_ridership_millions"] for m in line_metrics if "Alimentadora" in m["zone_role"] or "Periférico" in m["zone_role"] and "Anillo" not in m["zone_role"])
    core_m = max(0.0, total_real_m - commuter_m - ring_m - feeder_m)
    denom_m = max(1.0, total_real_m)

    trip_patterns = [
        {"label": "Intra-Núcleo y Ciudad Consolidada", "share_pct": round((core_m / denom_m) * 100.0, 1)},
        {"label": "Pendular Periferia ↔ Centro", "share_pct": round((commuter_m / denom_m) * 100.0, 1)},
        {"label": "Circuito Periférico (Línea A)", "share_pct": round((ring_m / denom_m) * 100.0, 1)},
        {"label": "Alimentación Periferia Exterior", "share_pct": round((feeder_m / denom_m) * 100.0, 1)},
    ]

    return {
        "metropolitan_population": metro_population,
        "inside_ring_population": inside_pop,
        "periphery_population": periph_pop,
        "coverage_inside_ring_pct": cov_inside_pct,
        "coverage_periphery_pct": cov_periph_pct,
        "total_coverage_pct": cov_total_pct,
        "population_covered_total": total_covered_pop,
        "demand_coverage_pct": demand_cov_pct,
        "latent_demand_millions": latent_demand_m,
        "zones_breakdown": zones_breakdown,
        "trip_patterns": trip_patterns,
        "total_annual_demand_projected_millions": TOTAL_SYSTEM_ANNUAL_DEMAND_MILLIONS,
        "total_annual_ridership_real_millions": total_real_m,
        "total_annual_ridership_projected_lines_millions": total_projected_m,
        "metro_annual_millions": metro_real_m,
        "brt_annual_millions": brt_real_m,
        "metro_share_pct": round((metro_real_m / max(1.0, total_real_m)) * 100.0, 1) if total_real_m > 0 else 78.0,
        "brt_share_pct": round((brt_real_m / max(1.0, total_real_m)) * 100.0, 1) if total_real_m > 0 else 22.0,
        "system_daily_weekday_passengers": total_daily_passengers,
        "annual_trips_per_capita": round((total_real_m * 1_000_000.0) / metro_population, 1),
        "lines_count": len(line_metrics),
        "top_5_lines_by_ridership": [
            {
                "code": item["line_code"],
                "name": item["line_name"],
                "annual_millions": item["real_annual_ridership_millions"],
                "daily_weekday": item["daily_passengers_weekday"],
            }
            for item in top_demanded
        ],
        "by_line": {m["line_code"]: m for m in line_metrics},
    }
