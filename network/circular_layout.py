"""
Transformación geométrica circular (estilo Koltsevaya / Metro de Moscú)
preservando estrictamente el orden y la secuencia original de las paradas.
"""

import math
from typing import Any, Dict, List, Optional, Tuple


DEFAULT_ORIGIN_X = 2120.0
DEFAULT_ORIGIN_Y = 1860.0
DEFAULT_RING_RADIUS = 1100.0
DEFAULT_INNER_PRESERVE_RADIUS = 680.0


def _ray_polygon_radius(
    dx: float,
    dy: float,
    poly_rel: List[Tuple[float, float]],
    fallback_radius: float,
) -> float:
    """Calcula la distancia radial desde el origen hasta el borde del polígono en dirección (dx, dy)."""
    n = len(poly_rel)
    for i in range(n):
        x1, y1 = poly_rel[i]
        x2, y2 = poly_rel[(i + 1) % n]
        ex = x2 - x1
        ey = y2 - y1
        det = dx * (-ey) - dy * (-ex)
        if abs(det) < 1e-9:
            continue
        t = (x1 * (-ey) - y1 * (-ex)) / det
        u = (dx * y1 - dy * x1) / det
        if t > 0.0 and -1e-6 <= u <= 1.0 + 1e-6:
            return t
    return fallback_radius


def _smoothstep_radial_morph(
    x: float,
    y: float,
    cx: float,
    cy: float,
    target_radius: float,
    poly_rel: List[Tuple[float, float]],
    inner_preserve_radius: float,
) -> Tuple[float, float]:
    """
    Ajusta suavemente estaciones y vértices cercanos para conservar alineaciones
    con el anillo circular sin deformar el núcleo central CBD ni provocar cruces exteriores.
    """
    vx = x - cx
    vy = y - cy
    r = math.hypot(vx, vy)
    if r < 1e-6:
        return round(x, 1), round(y, 1)

    dx = vx / r
    dy = vy / r
    r_poly = _ray_polygon_radius(dx, dy, poly_rel, target_radius)
    delta = target_radius - r_poly

    if r >= r_poly:
        new_r = r + delta
    elif r <= inner_preserve_radius:
        new_r = r
    else:
        span = max(1.0, r_poly - inner_preserve_radius)
        t = (r - inner_preserve_radius) / span
        s = t * t * (3.0 - 2.0 * t)
        new_r = r + s * delta

    return round(cx + new_r * dx, 1), round(cy + new_r * dy, 1)


def _compute_ring_angles_preserving_order(
    coords: List[Tuple[float, float]],
    cx: float,
    cy: float,
) -> Tuple[List[float], int]:
    """
    Calcula los ángulos polares de cada estación respetando estrictamente el orden dado.
    Si los ángulos actuales ya avanzan de forma monótona alrededor del centro en un sentido único,
    conserva el ángulo exacto de cada estación para mantener alineados los enlaces radiales.
    """
    n = len(coords)
    raw_angles = [math.atan2(y - cy, x - cx) for x, y in coords]

    area2 = 0.0
    for i in range(n):
        x1, y1 = coords[i][0] - cx, coords[i][1] - cy
        x2, y2 = coords[(i + 1) % n][0] - cx, coords[(i + 1) % n][1] - cy
        area2 += (x1 * y2) - (x2 * y1)
    winding_sign = 1 if area2 >= 0.0 else -1

    deltas: List[float] = []
    two_pi = 2.0 * math.pi
    for i in range(n):
        a1 = raw_angles[i]
        a2 = raw_angles[(i + 1) % n]
        diff = ((a2 - a1) * winding_sign) % two_pi
        deltas.append(diff)

    max_step = math.radians(60.0)
    is_monotonic = (
        all(0.0 < d < max_step for d in deltas)
        and abs(sum(deltas) - two_pi) < 0.08
    )
    if is_monotonic:
        return raw_angles, winding_sign

    # Fallback: distribuir ángulos monotónicamente proporcionales a la longitud acumulada
    seg_lens: List[float] = []
    total_len = 0.0
    for i in range(n):
        x1, y1 = coords[i]
        x2, y2 = coords[(i + 1) % n]
        seg = max(1.0, math.hypot(x2 - x1, y2 - y1))
        seg_lens.append(seg)
        total_len += seg

    theta_0 = raw_angles[0]
    angles: List[float] = [theta_0]
    acc = 0.0
    for i in range(n - 1):
        acc += seg_lens[i]
        angles.append(theta_0 + winding_sign * two_pi * (acc / total_len))
    return angles, winding_sign


def circularize_circular_line(
    line,
    all_stations=None,
    all_line_stations=None,
    target_radius: Optional[float] = None,
    center: Optional[Tuple[float, float]] = None,
    inner_preserve_radius: float = DEFAULT_INNER_PRESERVE_RADIUS,
    morph_neighbors: bool = True,
    persist: bool = False,
    mark_custom_modified: bool = False,
) -> Dict[str, Any]:
    """
    Proyecta las estaciones principales de una línea circular sobre una circunferencia
    perfecta estilo Metro de Moscú (Koltsevaya), conservando exactamente su `sequence` y orden.
    """
    from .models import LineStation, Station, TransitLine
    from .seed import xy_to_latlng

    line_stops = list(
        LineStation.objects.filter(line=line, branch="main")
        .select_related("station")
        .order_by("sequence", "id")
    )
    if len(line_stops) < 4:
        raise ValueError(
            f"La Línea {line.code} requiere al menos 4 estaciones en su trazo principal para circularizarse."
        )

    orig_coords = [(float(ls.station.x), float(ls.station.y)) for ls in line_stops]
    is_line_a = str(line.code).strip().upper() == "A"

    if center is not None:
        cx, cy = float(center[0]), float(center[1])
    elif is_line_a:
        cx, cy = DEFAULT_ORIGIN_X, DEFAULT_ORIGIN_Y
    else:
        cx = sum(p[0] for p in orig_coords) / len(orig_coords)
        cy = sum(p[1] for p in orig_coords) / len(orig_coords)

    if target_radius is not None:
        radius = float(target_radius)
    elif is_line_a:
        radius = DEFAULT_RING_RADIUS
    else:
        radii = [math.hypot(x - cx, y - cy) for x, y in orig_coords]
        radius = max(120.0, round(sum(radii) / len(radii), 1))

    if inner_preserve_radius >= radius:
        inner_preserve_radius = radius * 0.62

    angles, winding_sign = _compute_ring_angles_preserving_order(orig_coords, cx, cy)
    poly_rel = [(x - cx, y - cy) for x, y in orig_coords]

    ring_station_ids = set()
    new_ring_positions: Dict[int, Tuple[float, float]] = {}
    for ls, theta in zip(line_stops, angles):
        ring_station_ids.add(ls.station_id)
        nx = round(cx + radius * math.cos(theta), 1)
        ny = round(cy + radius * math.sin(theta), 1)
        new_ring_positions[ls.station_id] = (nx, ny)

    stations_pool = list(all_stations) if all_stations is not None else list(Station.objects.all())
    ls_pool = list(all_line_stations) if all_line_stations is not None else list(LineStation.objects.all())

    stations_to_update: List[Station] = []
    for st in stations_pool:
        old_x = float(st.x)
        old_y = float(st.y)
        if st.id in new_ring_positions:
            new_x, new_y = new_ring_positions[st.id]
        elif morph_neighbors:
            new_x, new_y = _smoothstep_radial_morph(
                old_x,
                old_y,
                cx,
                cy,
                radius,
                poly_rel,
                inner_preserve_radius,
            )
        else:
            continue

        if abs(new_x - old_x) >= 0.05 or abs(new_y - old_y) >= 0.05:
            lat, lng = xy_to_latlng(new_x, new_y)
            st.x = new_x
            st.y = new_y
            st.lat = round(lat, 6)
            st.lng = round(lng, 6)
            if mark_custom_modified:
                st.is_custom_modified = True
            stations_to_update.append(st)

    line_stations_to_update: List[LineStation] = []
    for ls in ls_pool:
        if ls.line_id == line.id and (ls.branch or "main") == "main":
            if ls.waypoints:
                ls.waypoints = []
                line_stations_to_update.append(ls)
        elif morph_neighbors and ls.waypoints:
            new_wps = []
            changed = False
            for wp in ls.waypoints:
                if isinstance(wp, (list, tuple)) and len(wp) >= 2:
                    wx, wy = float(wp[0]), float(wp[1])
                    nwx, nwy = _smoothstep_radial_morph(
                        wx,
                        wy,
                        cx,
                        cy,
                        radius,
                        poly_rel,
                        inner_preserve_radius,
                    )
                    if abs(nwx - wx) >= 0.05 or abs(nwy - wy) >= 0.05:
                        changed = True
                    new_wps.append([nwx, nwy])
            if changed:
                ls.waypoints = new_wps
                line_stations_to_update.append(ls)

    if persist:
        if stations_to_update:
            fields = ["x", "y", "lat", "lng"]
            if mark_custom_modified:
                fields.append("is_custom_modified")
            Station.objects.bulk_update(stations_to_update, fields)
        if line_stations_to_update:
            LineStation.objects.bulk_update(line_stations_to_update, ["waypoints"])
        update_line_fields = {}
        if not line.is_circular:
            line.is_circular = True
            update_line_fields["is_circular"] = True
        if mark_custom_modified and not line.is_custom_modified:
            line.is_custom_modified = True
            update_line_fields["is_custom_modified"] = True
        if update_line_fields:
            TransitLine.objects.filter(id=line.id).update(**update_line_fields)

    return {
        "line_code": line.code,
        "stops_count": len(line_stops),
        "center": [round(cx, 1), round(cy, 1)],
        "radius": round(radius, 1),
        "winding": "cw" if winding_sign >= 0 else "ccw",
        "moved_stations_count": len(stations_to_update),
        "updated_segments_count": len(line_stations_to_update),
        "order_preserved": True,
    }


def circularize_line_a_in_db(persist: bool = True) -> Optional[Dict[str, Any]]:
    """Convierte la Línea A (Circuito Periférico) en un círculo perfecto si existe en BD."""
    from .models import TransitLine

    line_a = TransitLine.objects.filter(code="A").first()
    if not line_a:
        return None
    return circularize_circular_line(
        line_a,
        target_radius=DEFAULT_RING_RADIUS,
        center=(DEFAULT_ORIGIN_X, DEFAULT_ORIGIN_Y),
        inner_preserve_radius=DEFAULT_INNER_PRESERVE_RADIUS,
        morph_neighbors=True,
        persist=persist,
    )
