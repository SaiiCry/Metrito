"""
Transformación geométrica circular (estilo Koltsevaya / Metro de Moscú)
preservando estrictamente el orden y la secuencia original de las paradas,
con ajuste Kåsa de centro/radio, regresión isotónica circular (PAVA),
campo de desplazamiento 2D continuo y adaptación automática de ramales y pasillos.
"""

import json
import math
from collections import defaultdict
from pathlib import Path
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


def fit_circle_kasa(coords: List[Tuple[float, float]]) -> Tuple[float, float, float]:
    """
    Ajuste algebraico de circunferencia por mínimos cuadrados (método Kåsa)
    con centrado numérico y respaldo al centro del bounding box si el sistema está mal condicionado.
    """
    n = len(coords)
    if n == 0:
        return DEFAULT_ORIGIN_X, DEFAULT_ORIGIN_Y, DEFAULT_RING_RADIUS

    xs = [float(p[0]) for p in coords]
    ys = [float(p[1]) for p in coords]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    bb_cx = 0.5 * (min_x + max_x)
    bb_cy = 0.5 * (min_y + max_y)
    bb_span = max(1.0, max_x - min_x, max_y - min_y)

    if n < 3:
        mean_r = max(40.0, sum(math.hypot(x - bb_cx, y - bb_cy) for x, y in zip(xs, ys)) / n)
        return bb_cx, bb_cy, mean_r

    mx = sum(xs) / n
    my = sum(ys) / n
    u = [x - mx for x in xs]
    v = [y - my for y in ys]

    suu = sum(a * a for a in u)
    suv = sum(a * b for a, b in zip(u, v))
    svv = sum(b * b for b in v)
    suuu = sum(a * a * a for a in u)
    svvv = sum(b * b * b for b in v)
    suvv = sum(a * b * b for a, b in zip(u, v))
    svuu = sum(b * a * a for a, b in zip(u, v))

    det = suu * svv - suv * suv
    if abs(det) < 1e-6:
        cx, cy = bb_cx, bb_cy
    else:
        rhs1 = 0.5 * (suuu + suvv)
        rhs2 = 0.5 * (svvv + svuu)
        uc = (rhs1 * svv - rhs2 * suv) / det
        vc = (suu * rhs2 - suv * rhs1) / det
        cx = mx + uc
        cy = my + vc
        if not (math.isfinite(cx) and math.isfinite(cy)) or math.hypot(cx - bb_cx, cy - bb_cy) > 0.6 * bb_span:
            cx, cy = bb_cx, bb_cy

    radii = [math.hypot(x - cx, y - cy) for x, y in zip(xs, ys)]
    mean_r = sum(radii) / n
    return cx, cy, mean_r


def is_circle_perfect(coords: List[Tuple[float, float]], tolerance: float = 2.5) -> bool:
    """Verifica si una secuencia de coordenadas ya forma una circunferencia dentro de la tolerancia dada."""
    if len(coords) < 6:
        return False
    cx, cy, mean_r = fit_circle_kasa(coords)
    if mean_r < 40.0:
        return False
    return all(abs(math.hypot(float(x) - cx, float(y) - cy) - mean_r) <= tolerance for x, y in coords)


def _pava_non_decreasing(values: List[float]) -> List[float]:
    """Pool Adjacent Violators Algorithm (PAVA) O(n) para regresión isotónica no decreciente."""
    blocks: List[Tuple[float, int]] = []  # (sum_val, count)
    for val in values:
        blocks.append((val, 1))
        while len(blocks) >= 2:
            s1, c1 = blocks[-2]
            s2, c2 = blocks[-1]
            if (s1 / c1) > (s2 / c2):
                blocks.pop()
                blocks[-1] = (s1 + s2, c1 + c2)
            else:
                break
    res: List[float] = []
    for s, c in blocks:
        avg = s / c
        res.extend([avg] * c)
    return res


def _compute_ring_angles_preserving_order(
    coords: List[Tuple[float, float]],
    cx: float,
    cy: float,
) -> Tuple[List[float], int]:
    """
    Calcula los ángulos polares de cada estación respetando estrictamente el orden dado.
    Desenvuelve los ángulos originales en el sentido de recorrido dominante y aplica
    regresión isotónica circular (PAVA) con separación angular mínima para resolver
    retrocesos locales o concavidades sin permutar ni superponer estaciones.
    """
    n = len(coords)
    two_pi = 2.0 * math.pi
    raw_angles = [math.atan2(y - cy, x - cx) for x, y in coords]

    area2 = 0.0
    for i in range(n):
        x1, y1 = coords[i][0] - cx, coords[i][1] - cy
        x2, y2 = coords[(i + 1) % n][0] - cx, coords[(i + 1) % n][1] - cy
        area2 += (x1 * y2) - (x2 * y1)
    winding_sign = 1 if area2 >= 0.0 else -1

    # Desenvolver ángulos siguiendo el sentido de giro dominante
    u: List[float] = [0.0]
    step_deltas: List[float] = []
    for i in range(1, n):
        d = ((raw_angles[i] - raw_angles[i - 1] + math.pi) % two_pi) - math.pi
        step = d * winding_sign
        step_deltas.append(step)
        u.append(u[-1] + step)
    d_close = ((raw_angles[0] - raw_angles[-1] + math.pi) % two_pi) - math.pi
    close_step = d_close * winding_sign
    step_deltas.append(close_step)
    total_turn = u[-1] + close_step

    max_step = math.radians(60.0)
    if all(0.001 < d < max_step for d in step_deltas) and abs(total_turn - two_pi) < 0.08:
        return raw_angles, winding_sign

    # Si el giro desenvuelto difiere demasiado de una vuelta completa (2*pi), usar longitud de arco
    if abs(total_turn - two_pi) > 0.6:
        seg_lens: List[float] = []
        total_len = 0.0
        for i in range(n):
            x1, y1 = coords[i]
            x2, y2 = coords[(i + 1) % n]
            seg = max(1.0, math.hypot(x2 - x1, y2 - y1))
            seg_lens.append(seg)
            total_len += seg
        u = [0.0]
        acc = 0.0
        for i in range(n - 1):
            acc += seg_lens[i]
            u.append(two_pi * (acc / total_len))

    min_gap = min((two_pi / n) * 0.35, 0.04)
    z = [u[i] - i * min_gap for i in range(n)]
    z_iso = _pava_non_decreasing(z)
    u_mon = [z_iso[i] + i * min_gap for i in range(n)]

    max_span = two_pi - min_gap
    span = u_mon[-1] - u_mon[0]
    if span > max_span:
        # Comprimir el exceso por encima de la separación mínima manteniendo el espaciado
        floor_step = min_gap * 0.85
        diffs = [u_mon[i + 1] - u_mon[i] for i in range(n - 1)]
        slacks = [max(0.0, d - floor_step) for d in diffs]
        total_slack = sum(slacks)
        excess = span - max_span
        if total_slack >= excess and total_slack > 1e-9:
            scale = (total_slack - excess) / total_slack
            u_scaled = [u_mon[0]]
            for d, sl in zip(diffs, slacks):
                step = floor_step + sl * scale if d > floor_step else d
                u_scaled.append(u_scaled[-1] + step)
            u_mon = u_scaled
        else:
            # Distribución uniforme manteniendo estricto crecimiento
            u_mon = [u_mon[0] + max_span * (i / max(1, n - 1)) for i in range(n)]

    # Desplazar globalmente para minimizar la desviación angular media respecto al trazo original
    offset = sum(u[i] - u_mon[i] for i in range(n)) / n
    angles = [raw_angles[0] + winding_sign * (u_mon[i] + offset) for i in range(n)]
    return angles, winding_sign


def _build_ring_displacement_field(
    orig_coords: List[Tuple[float, float]],
    new_coords: List[Tuple[float, float]],
    cx: float,
    cy: float,
) -> List[Tuple[float, float, float, float]]:
    """
    Construye una tabla angular ordenada y suavizada (ang, r_old, dx, dy) del
    desplazamiento entre la geometría original del anillo y la circunferencia final.
    """
    raw_entries: List[Tuple[float, float, float, float]] = []
    for (ox, oy), (nx, ny) in zip(orig_coords, new_coords):
        vx = ox - cx
        vy = oy - cy
        r_old = max(1.0, math.hypot(vx, vy))
        ang = math.atan2(vy, vx)
        raw_entries.append((ang, r_old, nx - ox, ny - oy))

    raw_entries.sort(key=lambda item: item[0])

    # Fusionar muestras con ángulo casi idéntico (< 1e-3 rad) para evitar saltos en tramos verticales
    merged: List[Tuple[float, float, float, float]] = []
    i = 0
    m = len(raw_entries)
    while i < m:
        ang0, r0, dx0, dy0 = raw_entries[i]
        sum_ang = ang0
        sum_r = r0
        sum_dx = dx0
        sum_dy = dy0
        cnt = 1
        j = i + 1
        while j < m and abs(raw_entries[j][0] - ang0) < 1e-3:
            sum_ang += raw_entries[j][0]
            sum_r += raw_entries[j][1]
            sum_dx += raw_entries[j][2]
            sum_dy += raw_entries[j][3]
            cnt += 1
            j += 1
        merged.append((sum_ang / cnt, sum_r / cnt, sum_dx / cnt, sum_dy / cnt))
        i = j

    k = len(merged)
    if k < 3:
        return merged

    # Suavizado circular ligero (0.2, 0.6, 0.2) sobre (r_old, dx, dy)
    smoothed: List[Tuple[float, float, float, float]] = []
    for idx in range(k):
        prev_e = merged[(idx - 1) % k]
        curr_e = merged[idx]
        next_e = merged[(idx + 1) % k]
        smoothed.append((
            curr_e[0],
            0.2 * prev_e[1] + 0.6 * curr_e[1] + 0.2 * next_e[1],
            0.2 * prev_e[2] + 0.6 * curr_e[2] + 0.2 * next_e[2],
            0.2 * prev_e[3] + 0.6 * curr_e[3] + 0.2 * next_e[3],
        ))
    return smoothed


def _sample_displacement_field(
    angle: float,
    field: List[Tuple[float, float, float, float]],
    fallback_r: float,
) -> Tuple[float, float, float]:
    """Interpola linealmente (r_poly, dx_ring, dy_ring) sobre el campo circular."""
    k = len(field)
    if k == 0:
        return fallback_r, 0.0, 0.0
    if k == 1:
        return field[0][1], field[0][2], field[0][3]

    two_pi = 2.0 * math.pi
    # Buscar intervalo [idx_a, idx_b] con wrap circular
    idx_b = 0
    while idx_b < k and field[idx_b][0] < angle:
        idx_b += 1

    if idx_b == 0:
        a_ang, a_r, a_dx, a_dy = field[-1]
        b_ang, b_r, b_dx, b_dy = field[0]
        a_ang -= two_pi
    elif idx_b == k:
        a_ang, a_r, a_dx, a_dy = field[-1]
        b_ang, b_r, b_dx, b_dy = field[0]
        b_ang += two_pi
    else:
        a_ang, a_r, a_dx, a_dy = field[idx_b - 1]
        b_ang, b_r, b_dx, b_dy = field[idx_b]

    span = b_ang - a_ang
    t = 0.0 if abs(span) < 1e-9 else max(0.0, min(1.0, (angle - a_ang) / span))
    r_poly = a_r + t * (b_r - a_r)
    dx_ring = a_dx + t * (b_dx - a_dx)
    dy_ring = a_dy + t * (b_dy - a_dy)
    return r_poly, dx_ring, dy_ring


def _clamp_relative_to_ring(
    nx: float,
    ny: float,
    cx: float,
    cy: float,
    r_orig: float,
    r_poly: float,
    target_radius: float,
    inner_preserve_radius: float,
) -> Tuple[float, float]:
    """Evita que estaciones interiores salgan del anillo o que exteriores entren en él."""
    vx = nx - cx
    vy = ny - cy
    new_r = math.hypot(vx, vy)
    if new_r < 1e-6:
        return nx, ny

    ux = vx / new_r
    uy = vy / new_r
    if r_orig < r_poly - 2.0:
        max_allowed = max(inner_preserve_radius, target_radius - max(18.0, min(r_poly - r_orig, 48.0)))
        if new_r > max_allowed:
            return cx + max_allowed * ux, cy + max_allowed * uy
    elif r_orig > r_poly + 2.0:
        min_allowed = target_radius + max(18.0, min(r_orig - r_poly, 48.0))
        if new_r < min_allowed:
            return cx + min_allowed * ux, cy + min_allowed * uy
    return nx, ny


def _morph_point_2d(
    x: float,
    y: float,
    cx: float,
    cy: float,
    target_radius: float,
    field: List[Tuple[float, float, float, float]],
    inner_preserve_radius: float,
) -> Tuple[float, float]:
    """
    Morfado 2D continuo que conserva intacto el núcleo central (<= inner_preserve_radius),
    interpola suavemente en la corona interior y traslada el entorno exterior manteniendo
    la topología sin cruces respecto a la circunferencia destino.
    """
    vx = x - cx
    vy = y - cy
    r = math.hypot(vx, vy)
    if r <= inner_preserve_radius or r < 1e-6:
        return round(x, 1), round(y, 1)

    ang = math.atan2(vy, vx)
    r_poly, dx_ring, dy_ring = _sample_displacement_field(ang, field, target_radius)

    if r < r_poly:
        span = max(1.0, r_poly - inner_preserve_radius)
        t = max(0.0, min(1.0, (r - inner_preserve_radius) / span))
        s = t * t * (3.0 - 2.0 * t)
        nx = x + s * dx_ring
        ny = y + s * dy_ring
    else:
        nx = x + dx_ring
        ny = y + dy_ring

    nx, ny = _clamp_relative_to_ring(nx, ny, cx, cy, r, r_poly, target_radius, inner_preserve_radius)
    return round(nx, 1), round(ny, 1)


def _clean_incident_waypoints(
    p_start: Tuple[float, float],
    p_end: Tuple[float, float],
    wps: List[List[float]],
) -> List[List[float]]:
    """
    Elimina waypoints demasiado cercanos a un extremo (< 12 px) o que generen
    un pliegue agudo (> 135°, cos < -0.7) tras adaptar un ramal conectado al anillo.
    """
    if not wps:
        return []
    pts: List[Tuple[float, float]] = [p_start]
    for wp in wps:
        wx, wy = float(wp[0]), float(wp[1])
        if math.hypot(wx - pts[-1][0], wy - pts[-1][1]) >= 12.0 and math.hypot(wx - p_end[0], wy - p_end[1]) >= 12.0:
            pts.append((wx, wy))
    pts.append(p_end)

    if len(pts) <= 2:
        return []

    filtered: List[Tuple[float, float]] = [pts[0]]
    for i in range(1, len(pts) - 1):
        ax, ay = filtered[-1]
        bx, by = pts[i]
        cx_p, cy_p = pts[i + 1]
        v1x, v1y = bx - ax, by - ay
        v2x, v2y = cx_p - bx, cy_p - by
        l1 = math.hypot(v1x, v1y)
        l2 = math.hypot(v2x, v2y)
        if l1 < 12.0 or l2 < 12.0:
            continue
        cos_ang = (v1x * v2x + v1y * v2y) / (l1 * l2)
        if cos_ang < -0.7:
            continue
        filtered.append((bx, by))

    return [[round(px, 1), round(py, 1)] for px, py in filtered[1:]]


def circularize_circular_line(
    line,
    all_stations=None,
    all_line_stations=None,
    target_radius: Optional[float] = None,
    center: Optional[Tuple[float, float]] = None,
    inner_preserve_radius: float = DEFAULT_INNER_PRESERVE_RADIUS,
    morph_neighbors: bool = True,
    adapt_branches: bool = True,
    persist: bool = False,
    mark_custom_modified: bool = False,
) -> Dict[str, Any]:
    """
    Proyecta las estaciones principales de una línea circular sobre una circunferencia
    perfecta estilo Metro de Moscú (Koltsevaya), conservando exactamente su `sequence` y orden,
    y adaptando suavemente el entorno, los ramales conectados y los pasillos de correspondencia.
    """
    from .models import LineStation, Station, TransitLine
    from .seed import get_cached_transfer_corridors, set_cached_transfer_corridors, xy_to_latlng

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
    fit_cx, fit_cy, fit_r = fit_circle_kasa(orig_coords)
    near_default_origin = math.hypot(fit_cx - DEFAULT_ORIGIN_X, fit_cy - DEFAULT_ORIGIN_Y) <= 120.0

    if center is not None:
        cx, cy = float(center[0]), float(center[1])
    elif is_line_a and near_default_origin:
        cx, cy = DEFAULT_ORIGIN_X, DEFAULT_ORIGIN_Y
    else:
        cx, cy = round(fit_cx, 1), round(fit_cy, 1)

    if target_radius is not None:
        radius = float(target_radius)
    elif is_line_a and center is None and near_default_origin and fit_r <= DEFAULT_RING_RADIUS * 1.15:
        radius = DEFAULT_RING_RADIUS
    else:
        min_circ_r = (len(line_stops) * 28.0) / (2.0 * math.pi)
        radius = max(120.0, round(fit_r, 1), round(min_circ_r, 1))

    orig_radii = [max(1.0, math.hypot(x - cx, y - cy)) for x, y in orig_coords]
    eff_inner_preserve = min(float(inner_preserve_radius), min(orig_radii) * 0.58, radius * 0.62)

    angles, winding_sign = _compute_ring_angles_preserving_order(orig_coords, cx, cy)

    ring_station_ids = set()
    new_ring_positions: Dict[int, Tuple[float, float]] = {}
    new_ring_coords: List[Tuple[float, float]] = []
    ring_displacements: Dict[int, Tuple[float, float]] = {}

    for ls, (ox, oy), theta in zip(line_stops, orig_coords, angles):
        ring_station_ids.add(ls.station_id)
        nx = round(cx + radius * math.cos(theta), 1)
        ny = round(cy + radius * math.sin(theta), 1)
        new_ring_positions[ls.station_id] = (nx, ny)
        new_ring_coords.append((nx, ny))
        ring_displacements[ls.station_id] = (nx - ox, ny - oy)

    field = _build_ring_displacement_field(orig_coords, new_ring_coords, cx, cy)

    stations_pool = list(all_stations) if all_stations is not None else list(Station.objects.all())
    ls_pool = list(all_line_stations) if all_line_stations is not None else list(LineStation.objects.all())

    stations_by_id: Dict[int, Station] = {st.id: st for st in stations_pool}

    # Precalcular acoplamiento por ramal (ramales secundarios de la línea circular y líneas radiales conectadas)
    coupled_acc: Dict[int, List[float]] = defaultdict(lambda: [0.0, 0.0, 0.0, 0.0])  # [sum_w_dx, sum_w_dy, sum_w, min_hop]
    chains: Dict[Tuple[int, str], List[LineStation]] = defaultdict(list)
    for ls in ls_pool:
        b_name = ls.branch or "main"
        chains[(ls.line_id, b_name)].append(ls)

    adapted_branches_set = set()
    if morph_neighbors and adapt_branches:
        hop_weights = {1: 0.55, 2: 0.28, 3: 0.12}
        for (cid, b_name), chain in chains.items():
            if cid == line.id and b_name == "main":
                continue
            chain.sort(key=lambda item: (item.sequence, item.id))
            has_ring_touch = any(item.station_id in ring_station_ids for item in chain)
            if not has_ring_touch:
                continue
            adapted_branches_set.add((cid, b_name))
            m_len = len(chain)
            for idx, item in enumerate(chain):
                if item.station_id not in ring_station_ids:
                    continue
                rdx, rdy = ring_displacements[item.station_id]
                for direction in (-1, 1):
                    for hop in (1, 2, 3):
                        pos = idx + direction * hop
                        if pos < 0 or pos >= m_len:
                            break
                        nbr_id = chain[pos].station_id
                        if nbr_id in ring_station_ids:
                            break
                        nbr_st = stations_by_id.get(nbr_id)
                        if not nbr_st:
                            break
                        r_nbr = math.hypot(float(nbr_st.x) - cx, float(nbr_st.y) - cy)
                        if r_nbr <= eff_inner_preserve:
                            break
                        w = hop_weights[hop]
                        entry = coupled_acc[nbr_id]
                        entry[0] += w * rdx
                        entry[1] += w * rdy
                        entry[2] += w
                        entry[3] = hop if entry[3] == 0.0 else min(entry[3], float(hop))

    new_coords_by_station_id: Dict[int, Tuple[float, float]] = {}
    stations_to_update: List[Station] = []

    for st in stations_pool:
        old_x = float(st.x)
        old_y = float(st.y)
        if st.id in new_ring_positions:
            new_x, new_y = new_ring_positions[st.id]
        elif morph_neighbors:
            fx, fy = _morph_point_2d(old_x, old_y, cx, cy, radius, field, eff_inner_preserve)
            if st.id in coupled_acc and coupled_acc[st.id][2] > 0.0:
                sum_wdx, sum_wdy, sum_w, min_hop = coupled_acc[st.id]
                avg_dx = sum_wdx / sum_w
                avg_dy = sum_wdy / sum_w
                blend = 0.50 if min_hop <= 1.0 else (0.28 if min_hop <= 2.0 else 0.14)
                cx_pos = old_x + avg_dx
                cy_pos = old_y + avg_dy
                bx = (1.0 - blend) * fx + blend * cx_pos
                by = (1.0 - blend) * fy + blend * cy_pos
                r_orig = math.hypot(old_x - cx, old_y - cy)
                ang_orig = math.atan2(old_y - cy, old_x - cx)
                r_poly, _, _ = _sample_displacement_field(ang_orig, field, radius)
                bx, by = _clamp_relative_to_ring(bx, by, cx, cy, r_orig, r_poly, radius, eff_inner_preserve)
                new_x, new_y = round(bx, 1), round(by, 1)
            else:
                new_x, new_y = fx, fy
        else:
            new_coords_by_station_id[st.id] = (old_x, old_y)
            continue

        new_coords_by_station_id[st.id] = (new_x, new_y)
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
    for (cid, b_name), chain in chains.items():
        chain.sort(key=lambda item: (item.sequence, item.id))
        m_len = len(chain)
        for idx, ls in enumerate(chain):
            if cid == line.id and b_name == "main":
                if ls.waypoints:
                    ls.waypoints = []
                    line_stations_to_update.append(ls)
            elif morph_neighbors and ls.waypoints:
                new_wps: List[List[float]] = []
                for wp in ls.waypoints:
                    if isinstance(wp, (list, tuple)) and len(wp) >= 2:
                        wx, wy = float(wp[0]), float(wp[1])
                        nwx, nwy = _morph_point_2d(wx, wy, cx, cy, radius, field, eff_inner_preserve)
                        new_wps.append([nwx, nwy])
                if adapt_branches and idx + 1 < m_len:
                    next_ls = chain[idx + 1]
                    if ls.station_id in ring_station_ids or next_ls.station_id in ring_station_ids:
                        p_a = new_coords_by_station_id.get(ls.station_id, (float(ls.station.x), float(ls.station.y)))
                        p_b = new_coords_by_station_id.get(next_ls.station_id, (float(next_ls.station.x), float(next_ls.station.y)))
                        new_wps = _clean_incident_waypoints(p_a, p_b, new_wps)
                if new_wps != ls.waypoints:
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

        if morph_neighbors:
            corridors = get_cached_transfer_corridors()
            if corridors:
                corridors_changed = False
                updated_corridors = []
                for corr in corridors:
                    c_copy = dict(corr)
                    wps = c_copy.get("waypoints")
                    if isinstance(wps, list) and wps:
                        new_cwps = []
                        for wp in wps:
                            if isinstance(wp, (list, tuple)) and len(wp) >= 2:
                                nwx, nwy = _morph_point_2d(
                                    float(wp[0]), float(wp[1]), cx, cy, radius, field, eff_inner_preserve
                                )
                                new_cwps.append([nwx, nwy])
                        if new_cwps != wps:
                            c_copy["waypoints"] = new_cwps
                            corridors_changed = True
                    updated_corridors.append(c_copy)
                if corridors_changed:
                    set_cached_transfer_corridors(updated_corridors)

        update_line_fields: Dict[str, Any] = {}
        if not line.is_circular:
            line.is_circular = True
            update_line_fields["is_circular"] = True
        if mark_custom_modified and not line.is_custom_modified:
            line.is_custom_modified = True
            update_line_fields["is_custom_modified"] = True
        if is_line_a:
            cg = dict(line.custom_geometry) if isinstance(line.custom_geometry, dict) else {}
            cg["line_a_auto_circularized_v2"] = True
            cg["circular_center"] = [round(cx, 1), round(cy, 1)]
            cg["circular_radius"] = round(radius, 1)
            if cg != line.custom_geometry:
                line.custom_geometry = cg
                update_line_fields["custom_geometry"] = cg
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
        "adapted_branches_count": len(adapted_branches_set),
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
        adapt_branches=True,
        persist=persist,
    )


def ensure_line_a_circular_in_db(persist: bool = True) -> Optional[Dict[str, Any]]:
    """
    Asegura de forma idempotente que la Línea A en la base de datos (SQLite / Neon Postgres)
    tenga trazado circular perfecto sin sobrescribir ediciones manuales posteriores del usuario.
    """
    from .models import LineStation, TransitLine
    from .seed import export_user_network_layer

    line_a = TransitLine.objects.filter(code="A").first()
    if not line_a:
        return None

    cg = dict(line_a.custom_geometry) if isinstance(line_a.custom_geometry, dict) else {}
    if cg.get("line_a_auto_circularized_v2") is True:
        return None

    main_stops = list(
        LineStation.objects.filter(line=line_a, branch="main")
        .select_related("station")
        .order_by("sequence", "id")
    )
    if len(main_stops) < 10:
        return None

    coords = [(float(ls.station.x), float(ls.station.y)) for ls in main_stops]
    has_wps = any(bool(ls.waypoints) for ls in main_stops)

    if line_a.is_circular and not has_wps and is_circle_perfect(coords, tolerance=2.5):
        if persist:
            fit_cx, fit_cy, fit_r = fit_circle_kasa(coords)
            cg["line_a_auto_circularized_v2"] = True
            cg["circular_center"] = [round(fit_cx, 1), round(fit_cy, 1)]
            cg["circular_radius"] = round(fit_r, 1)
            line_a.custom_geometry = cg
            TransitLine.objects.filter(id=line_a.id).update(custom_geometry=cg)
        return None

    res = circularize_circular_line(
        line_a,
        morph_neighbors=True,
        adapt_branches=True,
        persist=persist,
        mark_custom_modified=True,
    )
    if persist:
        export_user_network_layer()
    return res


def circularize_red_metro_json(json_path: Path) -> Dict[str, Any]:
    """
    Aplica la proyección circular perfecta de la Línea A directamente sobre el artefacto
    cartográfico `cartografia/red_metro.json` preservando el orden de sus 124 estaciones,
    adaptando ramales y tramos colindantes sin alterar `metadatos` ni `longitud_km`.
    """
    from .seed import xy_to_latlng

    datos = json.loads(json_path.read_text(encoding="utf-8"))
    est_por_id: Dict[str, Dict[str, Any]] = {e["id"]: e for e in datos["estaciones"]}
    linea_a = next((l for l in datos["lineas"] if l.get("id") == "linea-a" or l.get("codigo") == "A"), None)
    if not linea_a:
        raise ValueError("No se encontró la Línea A en cartografia/red_metro.json")

    ids_a: List[str] = list(linea_a["estaciones"])
    orig_coords = [
        (float(est_por_id[eid]["coordenadas"]["x"]), float(est_por_id[eid]["coordenadas"]["y"]))
        for eid in ids_a
    ]
    cx, cy = DEFAULT_ORIGIN_X, DEFAULT_ORIGIN_Y
    radius = DEFAULT_RING_RADIUS
    orig_radii = [max(1.0, math.hypot(x - cx, y - cy)) for x, y in orig_coords]
    eff_inner_preserve = min(DEFAULT_INNER_PRESERVE_RADIUS, min(orig_radii) * 0.58, radius * 0.62)

    angles, winding_sign = _compute_ring_angles_preserving_order(orig_coords, cx, cy)
    ring_set = set(ids_a)
    new_ring_pos: Dict[str, Tuple[float, float]] = {}
    new_ring_coords: List[Tuple[float, float]] = []
    ring_displacements: Dict[str, Tuple[float, float]] = {}

    for eid, (ox, oy), theta in zip(ids_a, orig_coords, angles):
        nx = round(cx + radius * math.cos(theta), 1)
        ny = round(cy + radius * math.sin(theta), 1)
        new_ring_pos[eid] = (nx, ny)
        new_ring_coords.append((nx, ny))
        ring_displacements[eid] = (nx - ox, ny - oy)

    field = _build_ring_displacement_field(orig_coords, new_ring_coords, cx, cy)

    # Acoplamiento de ramales en las demás líneas de red_metro.json
    coupled_acc: Dict[str, List[float]] = defaultdict(lambda: [0.0, 0.0, 0.0, 0.0])
    hop_weights = {1: 0.55, 2: 0.28, 3: 0.12}
    for l_obj in datos["lineas"]:
        if l_obj.get("id") == linea_a["id"]:
            continue
        seq_ids: List[str] = list(l_obj.get("estaciones", []))
        if not any(eid in ring_set for eid in seq_ids):
            continue
        m_len = len(seq_ids)
        for idx, eid in enumerate(seq_ids):
            if eid not in ring_set:
                continue
            rdx, rdy = ring_displacements[eid]
            for direction in (-1, 1):
                for hop in (1, 2, 3):
                    pos = idx + direction * hop
                    if pos < 0 or pos >= m_len:
                        break
                    nbr_id = seq_ids[pos]
                    if nbr_id in ring_set or nbr_id not in est_por_id:
                        break
                    nbr_c = est_por_id[nbr_id]["coordenadas"]
                    r_nbr = math.hypot(float(nbr_c["x"]) - cx, float(nbr_c["y"]) - cy)
                    if r_nbr <= eff_inner_preserve:
                        break
                    w = hop_weights[hop]
                    entry = coupled_acc[nbr_id]
                    entry[0] += w * rdx
                    entry[1] += w * rdy
                    entry[2] += w
                    entry[3] = hop if entry[3] == 0.0 else min(entry[3], float(hop))

    moved_count = 0
    for est in datos["estaciones"]:
        eid = est["id"]
        ox = float(est["coordenadas"]["x"])
        oy = float(est["coordenadas"]["y"])
        if eid in new_ring_pos:
            nx, ny = new_ring_pos[eid]
        else:
            fx, fy = _morph_point_2d(ox, oy, cx, cy, radius, field, eff_inner_preserve)
            if eid in coupled_acc and coupled_acc[eid][2] > 0.0:
                sum_wdx, sum_wdy, sum_w, min_hop = coupled_acc[eid]
                avg_dx = sum_wdx / sum_w
                avg_dy = sum_wdy / sum_w
                blend = 0.50 if min_hop <= 1.0 else (0.28 if min_hop <= 2.0 else 0.14)
                bx = (1.0 - blend) * fx + blend * (ox + avg_dx)
                by = (1.0 - blend) * fy + blend * (oy + avg_dy)
                r_orig = math.hypot(ox - cx, oy - cy)
                ang_orig = math.atan2(oy - cy, ox - cx)
                r_poly, _, _ = _sample_displacement_field(ang_orig, field, radius)
                bx, by = _clamp_relative_to_ring(bx, by, cx, cy, r_orig, r_poly, radius, eff_inner_preserve)
                nx, ny = round(bx, 1), round(by, 1)
            else:
                nx, ny = fx, fy

        if abs(nx - ox) >= 0.05 or abs(ny - oy) >= 0.05:
            lat, lon = xy_to_latlng(nx, ny)
            est["coordenadas"]["x"] = nx
            est["coordenadas"]["y"] = ny
            est["coordenadas_geograficas"]["lat"] = round(lat, 6)
            est["coordenadas_geograficas"]["lon"] = round(lon, 6)
            moved_count += 1

    # Actualizar puntos de tramos respetando extremos exactos y limpiando intermedios en Línea A
    updated_tramos = 0
    for tr in datos["tramos"]:
        p_orig = est_por_id[tr["origen"]]["coordenadas"]
        p_dest = est_por_id[tr["destino"]]["coordenadas"]
        start_pt = [p_orig["x"], p_orig["y"]]
        end_pt = [p_dest["x"], p_dest["y"]]
        if tr["linea"] == linea_a["id"]:
            new_pts = [start_pt, end_pt]
        else:
            old_pts = tr.get("puntos") or []
            if len(old_pts) > 2:
                mid_pts = []
                for wp in old_pts[1:-1]:
                    nwx, nwy = _morph_point_2d(
                        float(wp[0]), float(wp[1]), cx, cy, radius, field, eff_inner_preserve
                    )
                    mid_pts.append([nwx, nwy])
                if tr["origen"] in ring_set or tr["destino"] in ring_set:
                    cleaned = _clean_incident_waypoints((start_pt[0], start_pt[1]), (end_pt[0], end_pt[1]), mid_pts)
                    new_pts = [start_pt, *cleaned, end_pt]
                else:
                    new_pts = [start_pt, *mid_pts, end_pt]
            else:
                new_pts = [start_pt, end_pt]
        if new_pts != tr.get("puntos"):
            tr["puntos"] = new_pts
            updated_tramos += 1

    json_path.write_text(json.dumps(datos, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    return {
        "line_code": "A",
        "stops_count": len(ids_a),
        "center": [cx, cy],
        "radius": radius,
        "winding": "cw" if winding_sign >= 0 else "ccw",
        "moved_stations_count": moved_count,
        "updated_tramos_count": updated_tramos,
        "order_preserved": True,
    }
