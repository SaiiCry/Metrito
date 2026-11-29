"""
Transformación geométrica circular (estilo Koltsevaya / Metro de Moscú)
preservando estrictamente el orden y la secuencia original de las paradas,
con ajuste Kåsa de centro/radio, regresión isotónica circular (PAVA),
alineación cardinal de accesos, rectificación octilineal interior (cero ojo de pez),
traslación rígida por componentes exteriores y conectores limpios a 0°/45°/90°.
"""

import json
import math
from collections import defaultdict, deque
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple


DEFAULT_ORIGIN_X = 2120.0
DEFAULT_ORIGIN_Y = 1860.0
DEFAULT_RING_RADIUS = 1280.0
DEFAULT_INNER_PRESERVE_RADIUS = 680.0
_TAN_22_5 = math.tan(math.radians(22.5))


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
    Ajuste radial legacy conservado por compatibilidad con pruebas unitarias previas.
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


def _point_in_polygon(x: float, y: float, poly: List[Tuple[float, float]]) -> bool:
    """Clasifica por ray-casting si un punto (x, y) cae en el interior del polígono cerrado."""
    n = len(poly)
    if n < 3:
        return False
    inside = False
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / ((yj - yi) + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def fit_circle_kasa(coords: List[Tuple[float, float]]) -> Tuple[float, float, float]:
    """
    Ajuste algebraico de circunferencia por mínimos cuadrados (método Kåsa)
    con centrado numérico y respaldo al centro del bounding box si está mal condicionado.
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


def _octilinear_deviation_deg(dx: float, dy: float) -> float:
    """Devuelve la desviación angular en grados respecto al múltiplo de 45° más cercano."""
    ang = math.degrees(math.atan2(dy, dx)) % 360.0
    return abs(((ang + 22.5) % 45.0) - 22.5)


def _classify_octilinear_axis(dx: float, dy: float) -> str:
    """Clasifica un vector (dx, dy) en su eje octilineal más cercano: H, V, D+ o D-."""
    adx = abs(dx)
    ady = abs(dy)
    if ady <= adx * _TAN_22_5:
        return "H"
    if adx <= ady * _TAN_22_5:
        return "V"
    return "D+" if (dx * dy) >= 0.0 else "D-"


def _compute_octilinear_connector_waypoints(
    p_from: Tuple[float, float],
    p_to: Tuple[float, float],
    cx: float,
    cy: float,
    radius: float,
    keep_inside: bool,
) -> List[List[float]]:
    """
    Calcula un codo octilineal exacto (0° / 45° / 90°) entre p_from y p_to,
    eligiendo la orientación que permanece dentro o fuera del anillo según `keep_inside`.
    """
    x1, y1 = float(p_from[0]), float(p_from[1])
    x2, y2 = float(p_to[0]), float(p_to[1])
    dx = x2 - x1
    dy = y2 - y1
    adx = abs(dx)
    ady = abs(dy)
    if adx < 1.0 or ady < 1.0 or abs(adx - ady) < 1.0:
        return []

    sx = 1.0 if dx >= 0.0 else -1.0
    sy = 1.0 if dy >= 0.0 else -1.0
    if adx >= ady:
        wp_a = [round(x2 - sx * ady, 1), round(y1, 1)]
        wp_b = [round(x1 + sx * ady, 1), round(y2, 1)]
    else:
        wp_a = [round(x1, 1), round(y2 - sy * adx, 1)]
        wp_b = [round(x2, 1), round(y1 + sy * adx, 1)]

    ort_1 = [round(x1, 1), round(y2, 1)]
    ort_2 = [round(x2, 1), round(y1, 1)]
    ra = math.hypot(wp_a[0] - cx, wp_a[1] - cy)
    rb = math.hypot(wp_b[0] - cx, wp_b[1] - cy)

    if keep_inside:
        if ra < radius - 6.0:
            return [wp_a]
        if rb < radius - 6.0:
            return [wp_b]
        r1 = math.hypot(ort_1[0] - cx, ort_1[1] - cy)
        r2 = math.hypot(ort_2[0] - cx, ort_2[1] - cy)
        return [ort_1 if r1 <= r2 else ort_2]

    if rb > radius + 6.0:
        return [wp_b]
    if ra > radius + 6.0:
        return [wp_a]
    r1 = math.hypot(ort_1[0] - cx, ort_1[1] - cy)
    r2 = math.hypot(ort_2[0] - cx, ort_2[1] - cy)
    return [ort_1 if r1 >= r2 else ort_2]


def _pava_non_decreasing(values: List[float]) -> List[float]:
    """Pool Adjacent Violators Algorithm (PAVA) O(n) para regresión isotónica no decreciente."""
    blocks: List[Tuple[float, int]] = []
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
    preferred_angles: Optional[Dict[int, float]] = None,
) -> Tuple[List[float], int]:
    """
    Calcula los ángulos polares de cada estación respetando estrictamente el orden dado.
    Si `preferred_angles` sugiere intersecciones cardinales exactas, alinea las estaciones
    y aplica regresión isotónica circular (PAVA) con separación mínima para garantizar
    monotonía estricta sin superposiciones ni permutaciones.
    """
    n = len(coords)
    two_pi = 2.0 * math.pi
    raw_angles = [math.atan2(y - cy, x - cx) for x, y in coords]
    target_angles = [
        preferred_angles[i] if (preferred_angles and i in preferred_angles) else raw_angles[i]
        for i in range(n)
    ]

    area2 = 0.0
    for i in range(n):
        x1, y1 = coords[i][0] - cx, coords[i][1] - cy
        x2, y2 = coords[(i + 1) % n][0] - cx, coords[(i + 1) % n][1] - cy
        area2 += (x1 * y2) - (x2 * y1)
    winding_sign = 1 if area2 >= 0.0 else -1

    u: List[float] = [0.0]
    step_deltas: List[float] = []
    for i in range(1, n):
        d = ((target_angles[i] - target_angles[i - 1] + math.pi) % two_pi) - math.pi
        step = d * winding_sign
        step_deltas.append(step)
        u.append(u[-1] + step)
    d_close = ((target_angles[0] - target_angles[-1] + math.pi) % two_pi) - math.pi
    close_step = d_close * winding_sign
    step_deltas.append(close_step)
    total_turn = u[-1] + close_step

    max_step = math.radians(60.0)
    if all(0.001 < d < max_step for d in step_deltas) and abs(total_turn - two_pi) < 0.08:
        return target_angles, winding_sign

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
            u_mon = [u_mon[0] + max_span * (i / max(1, n - 1)) for i in range(n)]

    offset = sum(u[i] - u_mon[i] for i in range(n)) / n
    angles = [target_angles[0] + winding_sign * (u_mon[i] + offset) for i in range(n)]
    return angles, winding_sign


def _has_interior_distortion(
    interior_ids: Set[Any],
    coords_by_id: Dict[Any, Tuple[float, float]],
    segments: List[Tuple[Any, Any, Any, List[List[float]]]],
    tol_deg: float = 0.6,
) -> bool:
    """Detecta si existen tramos interiores desviados de los ejes octilineales 0° / 45° / 90°."""
    for _, u_id, v_id, wps in segments:
        if u_id not in interior_ids or v_id not in interior_ids:
            continue
        pts: List[Tuple[float, float]] = [coords_by_id[u_id]]
        for wp in wps:
            if isinstance(wp, (list, tuple)) and len(wp) >= 2:
                pts.append((float(wp[0]), float(wp[1])))
        pts.append(coords_by_id[v_id])
        for i in range(len(pts) - 1):
            dx = pts[i + 1][0] - pts[i][0]
            dy = pts[i + 1][1] - pts[i][1]
            if math.hypot(dx, dy) < 2.0:
                continue
            if _octilinear_deviation_deg(dx, dy) > tol_deg:
                return True
    return False


def _rectify_interior_octilinear(
    interior_ids: Set[Any],
    coords_by_id: Dict[Any, Tuple[float, float]],
    segments: List[Tuple[Any, Any, Any, List[List[float]]]],
    cx: float,
    cy: float,
    ref_radius: float,
) -> Tuple[Dict[Any, Tuple[float, float]], Dict[Any, List[List[float]]]]:
    """
    Rectifica todas las estaciones y waypoints interiores a ejes exactos 0° / 45° / 90°
    anclando el núcleo central (<= 0.55 * ref_radius) mediante proyección Gauss-Seidel
    iterativa y limpieza octilineal de respaldo para cualquier arista sobrerrestringida.
    """
    if not interior_ids:
        return {}, {}

    nodes: Dict[Any, List[float]] = {
        nid: [float(coords_by_id[nid][0]), float(coords_by_id[nid][1])]
        for nid in interior_ids
    }
    orig_nodes: Dict[Any, Tuple[float, float]] = {
        nid: (float(coords_by_id[nid][0]), float(coords_by_id[nid][1]))
        for nid in interior_ids
    }
    core_limit = 0.55 * max(120.0, ref_radius)
    is_core: Dict[Any, bool] = {
        nid: (math.hypot(orig_nodes[nid][0] - cx, orig_nodes[nid][1] - cy) <= core_limit)
        for nid in interior_ids
    }

    seg_chains: Dict[Any, List[Any]] = {}
    edges: List[Tuple[Any, Any, str]] = []
    wp_counter = 0

    for seg_key, u_id, v_id, wps in segments:
        if u_id not in interior_ids or v_id not in interior_ids:
            continue
        chain: List[Any] = [u_id]
        for wp in wps:
            if isinstance(wp, (list, tuple)) and len(wp) >= 2:
                vid = ("__wp", wp_counter)
                wp_counter += 1
                wx, wy = float(wp[0]), float(wp[1])
                nodes[vid] = [wx, wy]
                orig_nodes[vid] = (wx, wy)
                is_core[vid] = (math.hypot(wx - cx, wy - cy) <= core_limit)
                chain.append(vid)
        chain.append(v_id)
        seg_chains[seg_key] = chain

        for i in range(len(chain) - 1):
            a, b = chain[i], chain[i + 1]
            dx = nodes[b][0] - nodes[a][0]
            dy = nodes[b][1] - nodes[a][1]
            if math.hypot(dx, dy) < 1.0:
                continue
            edges.append((a, b, _classify_octilinear_axis(dx, dy)))

    if not edges:
        return {nid: orig_nodes[nid] for nid in interior_ids}, {}

    max_disp = max(240.0, 0.25 * max(120.0, ref_radius))
    for _ in range(220):
        for a, b, axis in edges:
            ca, cb = is_core[a], is_core[b]
            if ca and cb:
                continue
            if ca and not cb:
                fa, fb = 0.0, 1.0
            elif cb and not ca:
                fa, fb = 1.0, 0.0
            else:
                fa, fb = 0.5, 0.5

            if axis == "H":
                diff = nodes[b][1] - nodes[a][1]
                nodes[a][1] += diff * fa
                nodes[b][1] -= diff * fb
            elif axis == "V":
                diff = nodes[b][0] - nodes[a][0]
                nodes[a][0] += diff * fa
                nodes[b][0] -= diff * fb
            elif axis == "D+":
                err = (nodes[b][0] - nodes[a][0]) - (nodes[b][1] - nodes[a][1])
                nodes[a][0] += 0.5 * err * fa
                nodes[a][1] -= 0.5 * err * fa
                nodes[b][0] -= 0.5 * err * fb
                nodes[b][1] += 0.5 * err * fb
            elif axis == "D-":
                err = (nodes[b][0] - nodes[a][0]) + (nodes[b][1] - nodes[a][1])
                nodes[a][0] += 0.5 * err * fa
                nodes[a][1] += 0.5 * err * fa
                nodes[b][0] -= 0.5 * err * fb
                nodes[b][1] -= 0.5 * err * fb

        for nid, pos in nodes.items():
            ox, oy = orig_nodes[nid]
            dx_o = pos[0] - ox
            dy_o = pos[1] - oy
            dist_o = math.hypot(dx_o, dy_o)
            if dist_o > max_disp:
                scale = max_disp / dist_o
                pos[0] = ox + dx_o * scale
                pos[1] = oy + dy_o * scale

    rect_coords: Dict[Any, Tuple[float, float]] = {}
    for nid, pos in nodes.items():
        if not (isinstance(nid, tuple) and len(nid) == 2 and nid[0] == "__wp"):
            rect_coords[nid] = (round(pos[0] * 2.0) / 2.0, round(pos[1] * 2.0) / 2.0)

    rect_wps: Dict[Any, List[List[float]]] = {}
    for seg_key, chain in seg_chains.items():
        rebuilt: List[List[float]] = []
        for i in range(len(chain) - 1):
            a, b = chain[i], chain[i + 1]
            pa = rect_coords[a] if a in rect_coords else (round(nodes[a][0] * 2.0) / 2.0, round(nodes[a][1] * 2.0) / 2.0)
            pb = rect_coords[b] if b in rect_coords else (round(nodes[b][0] * 2.0) / 2.0, round(nodes[b][1] * 2.0) / 2.0)
            dx = pb[0] - pa[0]
            dy = pb[1] - pa[1]
            if math.hypot(dx, dy) >= 1.0 and _octilinear_deviation_deg(dx, dy) > 0.45:
                extra = _compute_octilinear_connector_waypoints(pa, pb, cx, cy, ref_radius * 2.0, keep_inside=True)
                rebuilt.extend(extra)
            if i + 1 < len(chain) - 1:
                rebuilt.append([round(pb[0], 1), round(pb[1], 1)])
        rect_wps[seg_key] = rebuilt

    return rect_coords, rect_wps


def _compute_preferred_cardinal_angles(
    ring_ids: List[Any],
    ring_coords: List[Tuple[float, float]],
    interior_ids: Set[Any],
    coords_by_id: Dict[Any, Tuple[float, float]],
    segments: List[Tuple[Any, Any, Any, List[List[float]]]],
    cx: float,
    cy: float,
    radius: float,
) -> Dict[int, float]:
    """
    Calcula ángulos de intersección cardinal exactos (H o V) para estaciones del anillo
    donde incide una línea interior recta horizontal/vertical dentro de ±6°.
    """
    ring_idx_by_id = {rid: idx for idx, rid in enumerate(ring_ids)}
    approaches: Dict[int, List[Tuple[str, float]]] = defaultdict(list)

    for _, u_id, v_id, wps in segments:
        if u_id in ring_idx_by_id and v_id in interior_ids:
            r_idx = ring_idx_by_id[u_id]
            p_adj = (float(wps[0][0]), float(wps[0][1])) if (wps and len(wps[0]) >= 2) else coords_by_id[v_id]
        elif v_id in ring_idx_by_id and u_id in interior_ids:
            r_idx = ring_idx_by_id[v_id]
            p_adj = (float(wps[-1][0]), float(wps[-1][1])) if (wps and len(wps[-1]) >= 2) else coords_by_id[u_id]
        else:
            continue

        ox, oy = ring_coords[r_idx]
        dx = ox - p_adj[0]
        dy = oy - p_adj[1]
        if math.hypot(dx, dy) < 2.0:
            continue
        if abs(dy) <= abs(dx) * _TAN_22_5 and abs(p_adj[1] - cy) < 0.94 * radius:
            approaches[r_idx].append(("H", p_adj[1]))
        elif abs(dx) <= abs(dy) * _TAN_22_5 and abs(p_adj[0] - cx) < 0.94 * radius:
            approaches[r_idx].append(("V", p_adj[0]))

    preferred: Dict[int, float] = {}
    two_pi = 2.0 * math.pi
    max_ang_shift = math.radians(6.0)
    for r_idx, items in approaches.items():
        if len(items) != 1:
            continue
        axis, coord_val = items[0]
        ox, oy = ring_coords[r_idx]
        raw_th = math.atan2(oy - cy, ox - cx)
        if axis == "H":
            dy_c = coord_val - cy
            dx_c = math.sqrt(max(0.0, radius * radius - dy_c * dy_c))
            x_cand = cx + (dx_c if ox >= cx else -dx_c)
            th_cand = math.atan2(dy_c, x_cand - cx)
        else:
            dx_c = coord_val - cx
            dy_c = math.sqrt(max(0.0, radius * radius - dx_c * dx_c))
            y_cand = cy + (dy_c if oy >= cy else -dy_c)
            th_cand = math.atan2(y_cand - cy, dx_c)

        diff = abs(((th_cand - raw_th + math.pi) % two_pi) - math.pi)
        if diff <= max_ang_shift:
            preferred[r_idx] = th_cand
    return preferred


def _compute_exterior_component_shifts(
    exterior_ids: Set[Any],
    ring_ids_set: Set[Any],
    coords_by_id: Dict[Any, Tuple[float, float]],
    ring_displacements: Dict[Any, Tuple[float, float]],
    segments: List[Tuple[Any, Any, Any, List[List[float]]]],
    cx: float,
    cy: float,
    radius: float,
    margin: float = 55.0,
) -> Tuple[Dict[Any, Tuple[float, float]], Dict[Any, Tuple[float, float]]]:
    """
    Agrupa estaciones exteriores en componentes conexos y calcula un único vector de traslación
    rígida por componente, preservando intactos todos los ángulos y simetrías exteriores.
    """
    if not exterior_ids:
        return {}, {}

    adj_ext: Dict[Any, Set[Any]] = defaultdict(set)
    ring_links: Dict[Any, List[Any]] = defaultdict(list)

    for _, u_id, v_id, _ in segments:
        if u_id in exterior_ids and v_id in exterior_ids:
            adj_ext[u_id].add(v_id)
            adj_ext[v_id].add(u_id)
        elif u_id in exterior_ids and v_id in ring_ids_set:
            ring_links[u_id].append(v_id)
        elif v_id in exterior_ids and u_id in ring_ids_set:
            ring_links[v_id].append(u_id)

    visited: Set[Any] = set()
    node_shift: Dict[Any, Tuple[float, float]] = {}
    comp_of_node: Dict[Any, int] = {}
    comp_shift: Dict[int, Tuple[float, float]] = {}
    comp_id = 0

    for seed_id in exterior_ids:
        if seed_id in visited:
            continue
        comp_nodes: List[Any] = []
        q = deque([seed_id])
        visited.add(seed_id)
        while q:
            curr = q.popleft()
            comp_nodes.append(curr)
            for nxt in adj_ext.get(curr, ()):
                if nxt not in visited:
                    visited.add(nxt)
                    q.append(nxt)

        connected_rings: List[Any] = []
        for nid in comp_nodes:
            connected_rings.extend(ring_links.get(nid, ()))

        if connected_rings:
            dx_c = sum(ring_displacements[rid][0] for rid in connected_rings) / len(connected_rings)
            dy_c = sum(ring_displacements[rid][1] for rid in connected_rings) / len(connected_rings)
        else:
            dx_c, dy_c = 0.0, 0.0

        min_req_r = radius + margin
        # Verificar si algún nodo del componente quedaría demasiado cerca o dentro del anillo
        gx = sum(coords_by_id[nid][0] + dx_c for nid in comp_nodes) / len(comp_nodes)
        gy = sum(coords_by_id[nid][1] + dy_c for nid in comp_nodes) / len(comp_nodes)
        gvx, gvy = gx - cx, gy - cy
        g_norm = math.hypot(gvx, gvy)
        if g_norm < 1e-6:
            # Respaldo radial usando el nodo más alejado del componente
            best_n = max(comp_nodes, key=lambda nid: math.hypot(coords_by_id[nid][0] - cx, coords_by_id[nid][1] - cy))
            gvx = coords_by_id[best_n][0] - cx
            gvy = coords_by_id[best_n][1] - cy
            g_norm = max(1.0, math.hypot(gvx, gvy))
        rux, ruy = gvx / g_norm, gvy / g_norm

        extra = 0.0
        for nid in comp_nodes:
            px = coords_by_id[nid][0] + dx_c - cx
            py = coords_by_id[nid][1] + dy_c - cy
            if math.hypot(px, py) < min_req_r:
                # Resolver |p + t * u|^2 >= min_req_r^2 para t >= 0
                b = px * rux + py * ruy
                c_val = (px * px + py * py) - (min_req_r * min_req_r)
                disc = max(0.0, b * b - c_val)
                t_need = -b + math.sqrt(disc)
                if t_need > extra:
                    extra = t_need

        dx_c = round(dx_c + extra * rux, 1)
        dy_c = round(dy_c + extra * ruy, 1)

        comp_shift[comp_id] = (dx_c, dy_c)
        for nid in comp_nodes:
            node_shift[nid] = (dx_c, dy_c)
            comp_of_node[nid] = comp_id
        comp_id += 1

    return node_shift, {nid: comp_shift[cid] for nid, cid in comp_of_node.items()}


def _adapt_corridors_cleanly(
    corridors: List[Dict[str, Any]],
    old_coords: Dict[Any, Tuple[float, float]],
    new_coords: Dict[Any, Tuple[float, float]],
    ext_shifts: Dict[Any, Tuple[float, float]],
    interior_ids: Set[Any],
    exterior_ids: Set[Any],
    ring_ids_set: Set[Any],
    cx: float,
    cy: float,
    radius: float,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Adapta pasillos de correspondencia manteniendo alineación octilineal 0°/45°/90°."""
    changed = False
    updated: List[Dict[str, Any]] = []
    for corr in corridors:
        c_copy = dict(corr)
        s1_id = c_copy.get("from_station_id") or c_copy.get("station1_id") or c_copy.get("fromStationId")
        s2_id = c_copy.get("to_station_id") or c_copy.get("station2_id") or c_copy.get("toStationId")
        wps = c_copy.get("waypoints")
        if s1_id in new_coords and s2_id in new_coords:
            p1 = new_coords[s1_id]
            p2 = new_coords[s2_id]
            moved_1 = s1_id in old_coords and math.hypot(p1[0] - old_coords[s1_id][0], p1[1] - old_coords[s1_id][1]) > 0.1
            moved_2 = s2_id in old_coords and math.hypot(p2[0] - old_coords[s2_id][0], p2[1] - old_coords[s2_id][1]) > 0.1
            if s1_id in exterior_ids and s2_id in exterior_ids and isinstance(wps, list) and wps:
                sh1 = ext_shifts.get(s1_id, (0.0, 0.0))
                sh2 = ext_shifts.get(s2_id, (0.0, 0.0))
                if sh1 == sh2 and (abs(sh1[0]) > 0.05 or abs(sh1[1]) > 0.05):
                    new_wps = [[round(float(wp[0]) + sh1[0], 1), round(float(wp[1]) + sh1[1], 1)] for wp in wps if isinstance(wp, (list, tuple)) and len(wp) >= 2]
                    if new_wps != wps:
                        c_copy["waypoints"] = new_wps
                        changed = True
            elif moved_1 or moved_2 or (isinstance(wps, list) and wps):
                keep_in = (s1_id in interior_ids) or (s2_id in interior_ids)
                new_wps = _compute_octilinear_connector_waypoints(p1, p2, cx, cy, radius, keep_inside=keep_in)
                if not new_wps and isinstance(wps, list) and wps:
                    new_wps = [[round((p1[0] + p2[0]) * 0.5, 1), round((p1[1] + p2[1]) * 0.5, 1)]]
                if new_wps != wps:
                    c_copy["waypoints"] = new_wps
                    changed = True
        updated.append(c_copy)
    return updated, changed


def circularize_circular_line(
    line,
    all_stations=None,
    all_line_stations=None,
    target_radius: Optional[float] = None,
    center: Optional[Tuple[float, float]] = None,
    inner_preserve_radius: float = DEFAULT_INNER_PRESERVE_RADIUS,
    morph_neighbors: bool = True,
    adapt_branches: bool = True,
    rectify_interior: bool = True,
    expand_ring: bool = True,
    persist: bool = False,
    mark_custom_modified: bool = False,
) -> Dict[str, Any]:
    """
    Proyecta las estaciones principales de una línea circular sobre una circunferencia
    perfecta estilo Metro de Moscú (Koltsevaya), conservando exactamente su `sequence` y orden,
    manteniendo intacta la rectitud 0°/45°/90° del interior (sin efecto ojo de pez),
    trasladando rígidamente componentes exteriores y generando conectores octilineales limpios.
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

    orig_ring_coords = [(float(ls.station.x), float(ls.station.y)) for ls in line_stops]
    ring_ids_ordered = [ls.station_id for ls in line_stops]
    ring_station_ids = set(ring_ids_ordered)

    is_line_a = str(line.code).strip().upper() == "A"
    fit_cx, fit_cy, fit_r = fit_circle_kasa(orig_ring_coords)
    near_default_origin = math.hypot(fit_cx - DEFAULT_ORIGIN_X, fit_cy - DEFAULT_ORIGIN_Y) <= 120.0

    if center is not None:
        cx, cy = float(center[0]), float(center[1])
    elif is_line_a and near_default_origin:
        cx, cy = DEFAULT_ORIGIN_X, DEFAULT_ORIGIN_Y
    else:
        cx, cy = round(fit_cx, 1), round(fit_cy, 1)

    stations_pool = list(all_stations) if all_stations is not None else list(Station.objects.all())
    ls_pool = list(all_line_stations) if all_line_stations is not None else list(LineStation.objects.all())

    coords_by_id: Dict[int, Tuple[float, float]] = {st.id: (float(st.x), float(st.y)) for st in stations_pool}
    for ls in line_stops:
        if ls.station_id not in coords_by_id:
            coords_by_id[ls.station_id] = (float(ls.station.x), float(ls.station.y))

    # Construir cadenas ordenadas y lista de segmentos para análisis topológico
    chains: Dict[Tuple[int, str], List[LineStation]] = defaultdict(list)
    for ls in ls_pool:
        chains[(ls.line_id, ls.branch or "main")].append(ls)

    all_segments: List[Tuple[int, int, int, List[List[float]]]] = []
    adapted_branches_set = set()
    for (cid, b_name), chain in chains.items():
        chain.sort(key=lambda item: (item.sequence, item.id))
        if cid == line.id and b_name == "main":
            continue
        if any(item.station_id in ring_station_ids for item in chain):
            adapted_branches_set.add((cid, b_name))
        for idx in range(len(chain) - 1):
            all_segments.append((chain[idx].id, chain[idx].station_id, chain[idx + 1].station_id, list(chain[idx].waypoints or [])))

    # Clasificar estaciones no pertenecientes al anillo en interior vs exterior
    interior_ids: Set[int] = set()
    exterior_ids: Set[int] = set()
    for st in stations_pool:
        if st.id in ring_station_ids:
            continue
        if _point_in_polygon(float(st.x), float(st.y), orig_ring_coords):
            interior_ids.add(st.id)
        else:
            exterior_ids.add(st.id)

    # Detectar y rectificar si el interior sufrió deformación ojo de pez previa
    rect_interior_coords: Dict[int, Tuple[float, float]] = {}
    rect_interior_wps: Dict[int, List[List[float]]] = {}
    if morph_neighbors and rectify_interior and _has_interior_distortion(interior_ids, coords_by_id, all_segments):
        rect_interior_coords, rect_interior_wps = _rectify_interior_octilinear(
            interior_ids, coords_by_id, all_segments, cx, cy, fit_r
        )
        for iid, nxy in rect_interior_coords.items():
            coords_by_id[iid] = nxy

    # Actualizar lista de segmentos con los waypoints interiores rectificados
    if rect_interior_wps:
        all_segments = [
            (sk, u, v, rect_interior_wps[sk] if sk in rect_interior_wps else wps)
            for (sk, u, v, wps) in all_segments
        ]

    # Medir el radio máximo interior para dimensionar la circunferencia con holgura
    max_in_r = 0.0
    for iid in interior_ids:
        ix, iy = coords_by_id[iid]
        max_in_r = max(max_in_r, math.hypot(ix - cx, iy - cy))
    for _, u_id, v_id, wps in all_segments:
        if u_id in interior_ids and v_id in interior_ids:
            for wp in wps:
                if isinstance(wp, (list, tuple)) and len(wp) >= 2:
                    max_in_r = max(max_in_r, math.hypot(float(wp[0]) - cx, float(wp[1]) - cy))

    min_circ_r = (len(line_stops) * 28.0) / (2.0 * math.pi)
    if target_radius is not None:
        radius = float(target_radius)
    elif is_line_a and center is None and near_default_origin and max_in_r <= DEFAULT_RING_RADIUS - 60.0:
        radius = DEFAULT_RING_RADIUS
    else:
        base_r = fit_r * (1.16 if expand_ring else 1.0)
        padded_in_r = max_in_r + max(110.0, fit_r * 0.10) if interior_ids else 0.0
        radius = max(120.0, round(base_r, 1), round(padded_in_r, 1), round(min_circ_r, 1))

    # Si un target_radius explícito es menor que el interior, aplicar solo escala uniforme de similitud (0% distorsión)
    interior_scale = 1.0
    if morph_neighbors and target_radius is not None and interior_ids and max_in_r > radius - 20.0 and max_in_r > 1.0:
        interior_scale = (radius - 32.0) / max_in_r
        for iid in interior_ids:
            ix, iy = coords_by_id[iid]
            coords_by_id[iid] = (
                round(cx + (ix - cx) * interior_scale, 1),
                round(cy + (iy - cy) * interior_scale, 1),
            )
        scaled_segments = []
        for sk, u_id, v_id, wps in all_segments:
            if u_id in interior_ids and v_id in interior_ids and wps:
                swps = [
                    [round(cx + (float(wp[0]) - cx) * interior_scale, 1), round(cy + (float(wp[1]) - cy) * interior_scale, 1)]
                    for wp in wps if isinstance(wp, (list, tuple)) and len(wp) >= 2
                ]
                scaled_segments.append((sk, u_id, v_id, swps))
            else:
                scaled_segments.append((sk, u_id, v_id, wps))
        all_segments = scaled_segments

    # Alineación cardinal suave + PAVA circular para el anillo
    preferred_angles = _compute_preferred_cardinal_angles(
        ring_ids_ordered, orig_ring_coords, interior_ids, coords_by_id, all_segments, cx, cy, radius
    )
    angles, winding_sign = _compute_ring_angles_preserving_order(
        orig_ring_coords, cx, cy, preferred_angles=preferred_angles
    )

    new_coords_by_id: Dict[int, Tuple[float, float]] = dict(coords_by_id)
    ring_displacements: Dict[int, Tuple[float, float]] = {}

    for rid, (ox, oy), theta in zip(ring_ids_ordered, orig_ring_coords, angles):
        nx = round(cx + radius * math.cos(theta), 1)
        ny = round(cy + radius * math.sin(theta), 1)
        new_coords_by_id[rid] = (nx, ny)
        ring_displacements[rid] = (nx - ox, ny - oy)

    # Traslación rígida por componente conectado para el exterior
    ext_shifts: Dict[int, Tuple[float, float]] = {}
    if morph_neighbors:
        ext_shifts, _ = _compute_exterior_component_shifts(
            exterior_ids, ring_station_ids, coords_by_id, ring_displacements, all_segments, cx, cy, radius, margin=55.0
        )
        for eid, (dx_c, dy_c) in ext_shifts.items():
            ox, oy = coords_by_id[eid]
            new_coords_by_id[eid] = (round(ox + dx_c, 1), round(oy + dy_c, 1))

    # Aplicar nuevas coordenadas a los objetos Station
    stations_to_update: List[Station] = []
    old_coords_snapshot: Dict[int, Tuple[float, float]] = {}
    for st in stations_pool:
        old_x = float(st.x)
        old_y = float(st.y)
        old_coords_snapshot[st.id] = (old_x, old_y)
        new_x, new_y = new_coords_by_id.get(st.id, (old_x, old_y))
        if abs(new_x - old_x) >= 0.05 or abs(new_y - old_y) >= 0.05:
            lat, lng = xy_to_latlng(new_x, new_y)
            st.x = new_x
            st.y = new_y
            st.lat = round(lat, 6)
            st.lng = round(lng, 6)
            if mark_custom_modified:
                st.is_custom_modified = True
            stations_to_update.append(st)

    # Actualizar waypoints de tramos (limpiar anillo, mantener/rectificar interior, trasladar exterior, codos octilineales en enlaces al anillo)
    line_stations_to_update: List[LineStation] = []
    for (cid, b_name), chain in chains.items():
        m_len = len(chain)
        for idx, ls in enumerate(chain):
            if cid == line.id and b_name == "main":
                if ls.waypoints:
                    ls.waypoints = []
                    line_stations_to_update.append(ls)
                continue

            if idx + 1 >= m_len:
                continue
            next_ls = chain[idx + 1]
            u_id = ls.station_id
            v_id = next_ls.station_id
            new_wps = list(ls.waypoints or [])

            if u_id in interior_ids and v_id in interior_ids:
                if ls.id in rect_interior_wps:
                    new_wps = rect_interior_wps[ls.id]
                elif interior_scale != 1.0 and new_wps:
                    new_wps = [
                        [round(cx + (float(wp[0]) - cx) * interior_scale, 1), round(cy + (float(wp[1]) - cy) * interior_scale, 1)]
                        for wp in new_wps if isinstance(wp, (list, tuple)) and len(wp) >= 2
                    ]
            elif morph_neighbors and u_id in exterior_ids and v_id in exterior_ids:
                sh = ext_shifts.get(u_id, (0.0, 0.0))
                if (abs(sh[0]) > 0.05 or abs(sh[1]) > 0.05) and new_wps:
                    new_wps = [
                        [round(float(wp[0]) + sh[0], 1), round(float(wp[1]) + sh[1], 1)]
                        for wp in new_wps if isinstance(wp, (list, tuple)) and len(wp) >= 2
                    ]
            elif morph_neighbors and adapt_branches and ((u_id in ring_station_ids) ^ (v_id in ring_station_ids)):
                p_u = new_coords_by_id[u_id]
                p_v = new_coords_by_id[v_id]
                other_id = v_id if u_id in ring_station_ids else u_id
                keep_in = other_id in interior_ids
                if keep_in:
                    wps_base = _compute_octilinear_connector_waypoints(
                        new_coords_by_id[other_id],
                        new_coords_by_id[u_id if u_id in ring_station_ids else v_id],
                        cx, cy, radius, keep_inside=True,
                    )
                    new_wps = list(reversed(wps_base)) if u_id in ring_station_ids else wps_base
                else:
                    wps_base = _compute_octilinear_connector_waypoints(
                        new_coords_by_id[u_id if u_id in ring_station_ids else v_id],
                        new_coords_by_id[other_id],
                        cx, cy, radius, keep_inside=False,
                    )
                    new_wps = wps_base if u_id in ring_station_ids else list(reversed(wps_base))

            if new_wps != (ls.waypoints or []):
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
                updated_corrs, corr_changed = _adapt_corridors_cleanly(
                    corridors, old_coords_snapshot, new_coords_by_id, ext_shifts,
                    interior_ids, exterior_ids, ring_station_ids, cx, cy, radius,
                )
                if corr_changed:
                    set_cached_transfer_corridors(updated_corrs)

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
            cg["line_a_rectified_interior_v3"] = True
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
        "rectified_interior_count": len(rect_interior_coords),
        "order_preserved": True,
    }


def circularize_line_a_in_db(persist: bool = True) -> Optional[Dict[str, Any]]:
    """Convierte la Línea A (Circuito Periférico) en un círculo perfecto sin distorsión interior."""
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
        rectify_interior=True,
        expand_ring=True,
        persist=persist,
    )


def ensure_line_a_circular_in_db(persist: bool = True) -> Optional[Dict[str, Any]]:
    """
    Asegura de forma idempotente que la Línea A en la base de datos (SQLite / Neon Postgres)
    tenga trazado circular perfecto sin ojo de pez ni deformación interior.
    """
    from .models import LineStation, Station, TransitLine
    from .seed import export_user_network_layer

    line_a = TransitLine.objects.filter(code="A").first()
    if not line_a:
        return None

    cg = dict(line_a.custom_geometry) if isinstance(line_a.custom_geometry, dict) else {}
    if cg.get("line_a_rectified_interior_v3") is True:
        return None

    main_stops = list(
        LineStation.objects.filter(line=line_a, branch="main")
        .select_related("station")
        .order_by("sequence", "id")
    )
    if len(main_stops) < 10:
        return None

    ring_coords = [(float(ls.station.x), float(ls.station.y)) for ls in main_stops]
    ring_ids = {ls.station_id for ls in main_stops}
    has_wps = any(bool(ls.waypoints) for ls in main_stops)
    is_perfect_ring = line_a.is_circular and not has_wps and is_circle_perfect(ring_coords, tolerance=2.5)

    has_warped_interior = False
    if is_perfect_ring:
        all_sts = list(Station.objects.all())
        coords_by_id = {st.id: (float(st.x), float(st.y)) for st in all_sts}
        interior_ids = {
            st.id for st in all_sts
            if st.id not in ring_ids and _point_in_polygon(float(st.x), float(st.y), ring_coords)
        }
        chains: Dict[Tuple[int, str], List[LineStation]] = defaultdict(list)
        for ls in LineStation.objects.all():
            chains[(ls.line_id, ls.branch or "main")].append(ls)
        segs: List[Tuple[int, int, int, List[List[float]]]] = []
        for (cid, b_name), chain in chains.items():
            if cid == line_a.id and b_name == "main":
                continue
            chain.sort(key=lambda item: (item.sequence, item.id))
            for idx in range(len(chain) - 1):
                segs.append((chain[idx].id, chain[idx].station_id, chain[idx + 1].station_id, list(chain[idx].waypoints or [])))
        has_warped_interior = _has_interior_distortion(interior_ids, coords_by_id, segs, tol_deg=0.6)

    if is_perfect_ring and not has_warped_interior:
        if persist:
            fit_cx, fit_cy, fit_r = fit_circle_kasa(ring_coords)
            cg["line_a_auto_circularized_v2"] = True
            cg["line_a_rectified_interior_v3"] = True
            cg["circular_center"] = [round(fit_cx, 1), round(fit_cy, 1)]
            cg["circular_radius"] = round(fit_r, 1)
            line_a.custom_geometry = cg
            TransitLine.objects.filter(id=line_a.id).update(custom_geometry=cg)
        return None

    res = circularize_circular_line(
        line_a,
        morph_neighbors=True,
        adapt_branches=True,
        rectify_interior=True,
        expand_ring=True,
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
    manteniendo el interior 100% recto en ángulos de 0°/45°/90° (cero ojo de pez),
    trasladando rígidamente componentes exteriores y generando conectores octilineales limpios.
    """
    from .seed import xy_to_latlng

    datos = json.loads(json_path.read_text(encoding="utf-8"))
    est_por_id: Dict[str, Dict[str, Any]] = {e["id"]: e for e in datos["estaciones"]}
    linea_a = next((l for l in datos["lineas"] if l.get("id") == "linea-a" or l.get("codigo") == "A"), None)
    if not linea_a:
        raise ValueError("No se encontró la Línea A en cartografia/red_metro.json")

    ids_a: List[str] = list(linea_a["estaciones"])
    orig_ring_coords = [
        (float(est_por_id[eid]["coordenadas"]["x"]), float(est_por_id[eid]["coordenadas"]["y"]))
        for eid in ids_a
    ]
    ring_set = set(ids_a)
    cx, cy = DEFAULT_ORIGIN_X, DEFAULT_ORIGIN_Y
    radius = DEFAULT_RING_RADIUS

    coords_by_id: Dict[str, Tuple[float, float]] = {
        eid: (float(est["coordenadas"]["x"]), float(est["coordenadas"]["y"]))
        for eid, est in est_por_id.items()
    }
    interior_ids: Set[str] = {
        eid for eid, (x, y) in coords_by_id.items()
        if eid not in ring_set and _point_in_polygon(x, y, orig_ring_coords)
    }
    exterior_ids: Set[str] = {
        eid for eid in coords_by_id if eid not in ring_set and eid not in interior_ids
    }

    all_segments: List[Tuple[str, str, str, List[List[float]]]] = [
        (tr["id"], tr["origen"], tr["destino"], list(tr.get("puntos", [])[1:-1]))
        for tr in datos["tramos"]
        if tr["linea"] != linea_a["id"]
    ]

    rect_interior_wps: Dict[str, List[List[float]]] = {}
    if _has_interior_distortion(interior_ids, coords_by_id, all_segments):
        rect_coords, rect_interior_wps = _rectify_interior_octilinear(
            interior_ids, coords_by_id, all_segments, cx, cy, radius
        )
        coords_by_id.update(rect_coords)
        all_segments = [
            (tid, u, v, rect_interior_wps[tid] if tid in rect_interior_wps else wps)
            for (tid, u, v, wps) in all_segments
        ]

    preferred_angles = _compute_preferred_cardinal_angles(
        ids_a, orig_ring_coords, interior_ids, coords_by_id, all_segments, cx, cy, radius
    )
    angles, winding_sign = _compute_ring_angles_preserving_order(
        orig_ring_coords, cx, cy, preferred_angles=preferred_angles
    )

    new_coords: Dict[str, Tuple[float, float]] = dict(coords_by_id)
    ring_displacements: Dict[str, Tuple[float, float]] = {}
    for eid, (ox, oy), theta in zip(ids_a, orig_ring_coords, angles):
        nx = round(cx + radius * math.cos(theta), 1)
        ny = round(cy + radius * math.sin(theta), 1)
        new_coords[eid] = (nx, ny)
        ring_displacements[eid] = (nx - ox, ny - oy)

    ext_shifts, _ = _compute_exterior_component_shifts(
        exterior_ids, ring_set, coords_by_id, ring_displacements, all_segments, cx, cy, radius, margin=55.0
    )
    for eid, (dx_c, dy_c) in ext_shifts.items():
        ox, oy = coords_by_id[eid]
        new_coords[eid] = (round(ox + dx_c, 1), round(oy + dy_c, 1))

    moved_count = 0
    for est in datos["estaciones"]:
        eid = est["id"]
        ox = float(est["coordenadas"]["x"])
        oy = float(est["coordenadas"]["y"])
        nx, ny = new_coords[eid]
        if abs(nx - ox) >= 0.05 or abs(ny - oy) >= 0.05:
            lat, lon = xy_to_latlng(nx, ny)
            est["coordenadas"]["x"] = nx
            est["coordenadas"]["y"] = ny
            est["coordenadas_geograficas"]["lat"] = round(lat, 6)
            est["coordenadas_geograficas"]["lon"] = round(lon, 6)
            moved_count += 1

    updated_tramos = 0
    for tr in datos["tramos"]:
        u_id = tr["origen"]
        v_id = tr["destino"]
        start_pt = [new_coords[u_id][0], new_coords[u_id][1]]
        end_pt = [new_coords[v_id][0], new_coords[v_id][1]]

        if tr["linea"] == linea_a["id"]:
            new_pts = [start_pt, end_pt]
        elif u_id in interior_ids and v_id in interior_ids:
            if tr["id"] in rect_interior_wps:
                new_pts = [start_pt, *rect_interior_wps[tr["id"]], end_pt]
            else:
                old_mid = [
                    [float(wp[0]), float(wp[1])]
                    for wp in tr.get("puntos", [])[1:-1]
                    if isinstance(wp, (list, tuple)) and len(wp) >= 2
                ]
                new_pts = [start_pt, *old_mid, end_pt]
        elif u_id in exterior_ids and v_id in exterior_ids:
            sh = ext_shifts.get(u_id, (0.0, 0.0))
            old_mid = [
                [round(float(wp[0]) + sh[0], 1), round(float(wp[1]) + sh[1], 1)]
                for wp in tr.get("puntos", [])[1:-1]
                if isinstance(wp, (list, tuple)) and len(wp) >= 2
            ]
            new_pts = [start_pt, *old_mid, end_pt]
        elif (u_id in ring_set) ^ (v_id in ring_set):
            other_id = v_id if u_id in ring_set else u_id
            ring_id = u_id if u_id in ring_set else v_id
            keep_in = other_id in interior_ids
            if keep_in:
                wps_base = _compute_octilinear_connector_waypoints(
                    new_coords[other_id], new_coords[ring_id], cx, cy, radius, keep_inside=True
                )
                mid_pts = list(reversed(wps_base)) if u_id in ring_set else wps_base
            else:
                wps_base = _compute_octilinear_connector_waypoints(
                    new_coords[ring_id], new_coords[other_id], cx, cy, radius, keep_inside=False
                )
                mid_pts = wps_base if u_id in ring_set else list(reversed(wps_base))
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
