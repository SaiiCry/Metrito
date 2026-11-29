"""
Pruebas Unitarias para la Transformación Circular estilo Metro de Moscú (Koltsevaya).
Verifica:
1. Conservación estricta del orden y secuencia de las paradas.
2. Proyección exacta sobre circunferencia de radio R.
3. Ajuste suave de estaciones vecinas preservando el núcleo central (CBD) sin colisiones.
"""

import json
import math
import pytest
from network.models import TransitLine, Station, LineStation
from network.circular_layout import (
    circularize_circular_line,
    ensure_line_a_circular_in_db,
    fit_circle_kasa,
    _smoothstep_radial_morph,
)


@pytest.mark.unit
class TestCircularLayout:
    def test_smoothstep_preserves_inner_core_and_shifts_ring_outer(self):
        poly_rel = [(800.0, 0.0), (0.0, 800.0), (-800.0, 0.0), (0.0, -800.0)]
        # Estación en núcleo CBD (r=300 <= 500) no se mueve
        nx, ny = _smoothstep_radial_morph(2120.0 + 300.0, 1860.0, 2120.0, 1860.0, 1000.0, poly_rel, 500.0)
        assert (nx, ny) == (2420.0, 1860.0)

        # Estación exterior en dirección cardinal (r=1100 >= r_poly=800) se desplaza +200 sin solapar
        ox, oy = _smoothstep_radial_morph(2120.0 + 1100.0, 1860.0, 2120.0, 1860.0, 1000.0, poly_rel, 500.0)
        assert (ox, oy) == (3420.0, 1860.0)

    def test_circularize_preserves_exact_order_and_sequences_on_db(self, db):
        line = TransitLine.objects.create(
            code="AC",
            name="Línea Circular Test",
            route_title="Anillo",
            color="#9B6B43",
            text_color="#FFFFFF",
            network_type="metro",
            line_subtype="convencional",
            is_circular=False,
        )
        # Crear un octágono/rombo no-monótono parcial en sentido horario alrededor de (2120, 1860)
        coords = [
            (2120.0, 900.0),
            (2700.0, 1100.0),
            (3100.0, 1860.0),
            (2750.0, 2600.0),
            (2120.0, 2800.0),
            (1500.0, 2600.0),
            (1100.0, 1860.0),
            (1550.0, 1150.0),
        ]
        station_ids_in_order = []
        for idx, (x, y) in enumerate(coords):
            st = Station.objects.create(
                code=f"st-ac-{idx}",
                name=f"Anillo {idx}",
                x=x,
                y=y,
                lat=19.42,
                lng=-99.14,
            )
            station_ids_in_order.append(st.id)
            LineStation.objects.create(
                line=line,
                station=st,
                sequence=idx,
                branch="main",
                waypoints=[[x + 15, y + 15]],
            )

        res = circularize_circular_line(
            line,
            target_radius=1000.0,
            center=(2120.0, 1860.0),
            morph_neighbors=True,
            persist=True,
        )
        assert res["order_preserved"] is True
        assert res["radius"] == 1000.0
        assert res["stops_count"] == 8

        line.refresh_from_db()
        assert line.is_circular is True

        reloaded_stops = list(
            LineStation.objects.filter(line=line, branch="main")
            .select_related("station")
            .order_by("sequence")
        )
        assert [ls.station_id for ls in reloaded_stops] == station_ids_in_order
        assert [ls.sequence for ls in reloaded_stops] == list(range(8))
        for ls in reloaded_stops:
            assert ls.waypoints == []
            r = math.hypot(ls.station.x - 2120.0, ls.station.y - 1860.0)
            assert abs(r - 1000.0) <= 0.2

    def test_circularize_non_monotonic_preserves_custom_sequence(self, db):
        """Incluso con zigzags no monótonos, nunca reordena las paradas del usuario."""
        line = TransitLine.objects.create(
            code="Z",
            name="Anillo Irregular",
            route_title="Irregular",
            color="#8B5A2B",
            text_color="#FFFFFF",
            network_type="metro",
            line_subtype="convencional",
            is_circular=True,
        )
        coords = [
            (2120.0, 1200.0),
            (2500.0, 1400.0),
            (2400.0, 1750.0),  # ligero retroceso angular
            (2700.0, 2100.0),
            (2120.0, 2500.0),
            (1500.0, 1860.0),
        ]
        expected_ids = []
        for idx, (x, y) in enumerate(coords):
            st = Station.objects.create(code=f"st-z-{idx}", name=f"Z {idx}", x=x, y=y, lat=19.42, lng=-99.14)
            expected_ids.append(st.id)
            LineStation.objects.create(line=line, station=st, sequence=idx, branch="main")

        res = circularize_circular_line(line, target_radius=700.0, center=(2120.0, 1860.0), persist=True)
        assert res["order_preserved"] is True

        reloaded = list(LineStation.objects.filter(line=line).select_related("station").order_by("sequence"))
        assert [ls.station_id for ls in reloaded] == expected_ids
        for ls in reloaded:
            r = math.hypot(ls.station.x - 2120.0, ls.station.y - 1860.0)
            assert abs(r - 700.0) <= 0.2

    def test_circularize_offcenter_nonconvex_catalog_line_a_preserves_order_and_center(self, db, monkeypatch, tmp_path):
        """
        Reproduce el trazo irregular, descentrado y no convexo de Línea A en catalog_data.py
        (bolsillo sur Arnau -> Aeropuerto -> Santa Ana y retroceso La Pastora -> Ciudad Azteca).
        Valida círculo perfecto alrededor del centro real (~6209, 2341), orden exacto y ángulos monótonos.
        """
        from network import catalog_data, seed

        monkeypatch.setattr(seed, "RUTA_USER_EDITS_JSON", tmp_path / "user_network_edits.json")

        la_spec = next(l for l in catalog_data.LINES_CATALOG if l["code"] == "A")
        anchors = catalog_data.RAW_ANCHORS
        n = len(la_spec["stations"])
        pts = [None] * n
        known = []
        for idx, st_tuple in enumerate(la_spec["stations"]):
            if st_tuple[0] in anchors:
                pts[idx] = anchors[st_tuple[0]]
                known.append(idx)

        for k_idx in range(len(known)):
            i1 = known[k_idx]
            i2 = known[(k_idx + 1) % len(known)]
            x1, y1 = pts[i1]
            x2, y2 = pts[i2]
            steps = (i2 - i1) % n
            for s in range(1, steps):
                t = s / steps
                pts[(i1 + s) % n] = (x1 + t * (x2 - x1), y1 + t * (y2 - y1))

        line_a = TransitLine.objects.create(
            code="A",
            name="Línea A (Circuito Periférico)",
            route_title="Kassiane – Circuito Periférico",
            color="#0F7173",
            text_color="#FFFFFF",
            network_type="metro",
            line_subtype="alimentadora",
            is_circular=True,
        )
        expected_ids = []
        for idx, (st_tuple, (px, py)) in enumerate(zip(la_spec["stations"], pts)):
            st = Station.objects.create(
                code=f"cat-a-{idx}",
                name=st_tuple[0],
                x=round(px, 1),
                y=round(py, 1),
                lat=19.42,
                lng=-99.14,
            )
            expected_ids.append(st.id)
            LineStation.objects.create(line=line_a, station=st, sequence=idx, branch="main")

        res = circularize_circular_line(line_a, morph_neighbors=True, adapt_branches=True, persist=True)
        cx, cy = res["center"]
        radius = res["radius"]

        assert res["order_preserved"] is True
        assert res["stops_count"] == 124
        # No debe teletransportarse al origen por defecto (2120, 1860)
        assert math.hypot(cx - 2120.0, cy - 1860.0) > 3000.0
        assert radius >= 1200.0

        reloaded = list(
            LineStation.objects.filter(line=line_a, branch="main")
            .select_related("station")
            .order_by("sequence")
        )
        assert [ls.station_id for ls in reloaded] == expected_ids

        angles = [math.atan2(ls.station.y - cy, ls.station.x - cx) for ls in reloaded]
        for ls in reloaded:
            r = math.hypot(ls.station.x - cx, ls.station.y - cy)
            assert abs(r - radius) <= 0.25

        # Verificar estricta monotonía angular alrededor del círculo sin superposiciones
        two_pi = 2.0 * math.pi
        winding_sign = 1 if res["winding"] == "cw" else -1
        step_deltas = [((angles[(i + 1) % n] - angles[i]) * winding_sign) % two_pi for i in range(n)]
        assert all(d > 0.005 for d in step_deltas)
        assert abs(sum(step_deltas) - two_pi) < 1e-2

    def test_circularize_adapts_branches_and_corridors_without_crossings(self, db, monkeypatch, tmp_path):
        """
        Verifica adaptación de ramales secundarios de la línea circular, líneas radiales
        conectadas y pasillos de correspondencia, sin cruzar al interior/exterior ni mover el núcleo.
        """
        from network import seed

        monkeypatch.setattr(seed, "RUTA_USER_EDITS_JSON", tmp_path / "user_network_edits.json")

        cx, cy = 2120.0, 1860.0
        ring_line = TransitLine.objects.create(
            code="R",
            name="Línea Anillo",
            route_title="Anillo",
            color="#0F7173",
            text_color="#FFFFFF",
            network_type="metro",
            line_subtype="convencional",
            is_circular=True,
        )
        # Anillo poligonal achatado en el sur (y=2400 en vez de 2860)
        ring_coords = [
            (2120.0, 860.0),
            (2980.0, 1260.0),
            (3120.0, 1860.0),
            (2700.0, 2380.0),
            (2120.0, 2320.0),
            (1540.0, 2380.0),
            (1120.0, 1860.0),
            (1260.0, 1260.0),
        ]
        ring_stations = []
        for idx, (x, y) in enumerate(ring_coords):
            st = Station.objects.create(code=f"ring-{idx}", name=f"Ring {idx}", x=x, y=y, lat=19.42, lng=-99.14)
            ring_stations.append(st)
            LineStation.objects.create(line=ring_line, station=st, sequence=idx, branch="main")

        # Ramal secundario saliendo al exterior desde el nodo sur (idx 4: 2120, 2320)
        br_ext1 = Station.objects.create(code="br-ext-1", name="Ramal Ext 1", x=2120.0, y=2520.0, lat=19.41, lng=-99.14)
        br_ext2 = Station.objects.create(code="br-ext-2", name="Ramal Ext 2", x=2120.0, y=2760.0, lat=19.40, lng=-99.14)
        LineStation.objects.create(line=ring_line, station=ring_stations[4], sequence=0, branch="ramal-sur", waypoints=[[2120.0, 2420.0]])
        LineStation.objects.create(line=ring_line, station=br_ext1, sequence=1, branch="ramal-sur")
        LineStation.objects.create(line=ring_line, station=br_ext2, sequence=2, branch="ramal-sur")

        # Línea radial conectando núcleo CBD -> corona interior -> nodo sur del anillo
        rad_line = TransitLine.objects.create(
            code="RAD",
            name="Línea Radial",
            route_title="Centro – Sur",
            color="#D9232E",
            text_color="#FFFFFF",
            network_type="metro",
            line_subtype="convencional",
        )
        cbd_st = Station.objects.create(code="rad-cbd", name="Núcleo CBD", x=2120.0, y=1950.0, lat=19.42, lng=-99.14)
        mid_st = Station.objects.create(code="rad-mid", name="Corona Sur", x=2120.0, y=2260.0, lat=19.415, lng=-99.14)
        LineStation.objects.create(line=rad_line, station=cbd_st, sequence=0, branch="main")
        LineStation.objects.create(line=rad_line, station=mid_st, sequence=1, branch="main", waypoints=[[2120.0, 2290.0]])
        LineStation.objects.create(line=rad_line, station=ring_stations[4], sequence=2, branch="main")

        seed.set_cached_transfer_corridors([
            {"id": "corr-1", "from_station_id": mid_st.id, "to_station_id": br_ext1.id, "waypoints": [[2120.0, 2400.0]]}
        ])

        res = circularize_circular_line(
            ring_line,
            target_radius=1000.0,
            center=(cx, cy),
            inner_preserve_radius=500.0,
            morph_neighbors=True,
            adapt_branches=True,
            persist=True,
        )
        assert res["adapted_branches_count"] >= 2
        assert LineStation.objects.filter(line=ring_line, branch="ramal-sur").count() == 3
        assert LineStation.objects.filter(line=rad_line, branch="main").count() == 3

        cbd_st.refresh_from_db()
        mid_st.refresh_from_db()
        br_ext1.refresh_from_db()
        br_ext2.refresh_from_db()

        # Núcleo intacto
        assert (cbd_st.x, cbd_st.y) == (2120.0, 1950.0)
        # Estación interior permanece estrictamente dentro del anillo (R=1000)
        assert math.hypot(mid_st.x - cx, mid_st.y - cy) < 1000.0
        # Estaciones del ramal exterior permanecen estrictamente fuera del anillo (R=1000)
        assert math.hypot(br_ext1.x - cx, br_ext1.y - cy) > 1000.0
        assert math.hypot(br_ext2.x - cx, br_ext2.y - cy) > 1000.0

        updated_corrs = seed.get_cached_transfer_corridors()
        assert updated_corrs[0]["waypoints"] != [[2120.0, 2400.0]]
        seed.set_cached_transfer_corridors([])

    def test_ensure_line_a_circular_in_db_is_idempotent(self, db, monkeypatch, tmp_path):
        """Auto-circulariza una BD existente con Línea A poligonal una sola vez y respeta ediciones manuales posteriores."""
        from network import seed

        monkeypatch.setattr(seed, "RUTA_USER_EDITS_JSON", tmp_path / "user_network_edits.json")

        line_a = TransitLine.objects.create(
            code="A",
            name="Línea A (Circuito Periférico)",
            route_title="Circuito",
            color="#0F7173",
            text_color="#FFFFFF",
            network_type="metro",
            line_subtype="alimentadora",
            is_circular=True,
        )
        cx, cy = 4000.0, 3000.0
        n = 12
        stops_st = []
        for idx in range(n):
            ang = (2.0 * math.pi * idx) / n
            r = 900.0 if idx % 2 == 0 else 1250.0
            st = Station.objects.create(
                code=f"auto-a-{idx}",
                name=f"Auto A {idx}",
                x=round(cx + r * math.cos(ang), 1),
                y=round(cy + r * math.sin(ang), 1),
                lat=19.42,
                lng=-99.14,
            )
            stops_st.append(st)
            LineStation.objects.create(line=line_a, station=st, sequence=idx, branch="main")

        first_res = ensure_line_a_circular_in_db(persist=True)
        assert first_res is not None
        assert first_res["stops_count"] == n

        line_a.refresh_from_db()
        assert (line_a.custom_geometry or {}).get("line_a_auto_circularized_v2") is True
        assert (line_a.custom_geometry or {}).get("line_a_rectified_interior_v3") is True
        coords_after = [(st.x, st.y) for st in Station.objects.filter(id__in=[s.id for s in stops_st]).order_by("id")]
        fit_cx, fit_cy, fit_r = fit_circle_kasa(coords_after)
        assert all(abs(math.hypot(x - fit_cx, y - fit_cy) - fit_r) <= 0.3 for x, y in coords_after)

        # Simular edición manual posterior y confirmar que ensure_line_a_circular_in_db no la sobrescribe
        edited_st = stops_st[0]
        edited_st.refresh_from_db()
        edited_st.x += 45.0
        edited_st.save()

        second_res = ensure_line_a_circular_in_db(persist=True)
        assert second_res is None
        edited_st.refresh_from_db()
        assert abs(edited_st.x - (coords_after[0][0] + 45.0)) < 0.1

    def test_circularize_zero_fisheye_preserves_straight_interior_lines_and_rectifies_warped(self, db, monkeypatch, tmp_path):
        """
        Caso A: interior octilineal recto + anillo poligonal -> tras circularizar, todos los tramos
        interiores conservan exactamente 0°/45°/90° (cero ojo de pez) y los conectores al anillo son octilineales.
        Caso B: anillo circular + interior deformado por ojo de pez (~12°) -> al rectificar, el radio se amplía
        y los tramos interiores vuelven a ejes exactos 0°/45°/90° sin perder estaciones ni tramos.
        """
        from network import seed
        from network.circular_layout import _octilinear_deviation_deg

        monkeypatch.setattr(seed, "RUTA_USER_EDITS_JSON", tmp_path / "user_network_edits.json")
        cx, cy = 2120.0, 1860.0

        # --- Caso A: Interior recto y anillo poligonal achatado ---
        line_a = TransitLine.objects.create(
            code="AC",
            name="Circuito Sin Ojo de Pez",
            route_title="Circuito",
            color="#0F7173",
            text_color="#FFFFFF",
            network_type="metro",
            line_subtype="convencional",
            is_circular=True,
        )
        oct_pts = [
            (2120.0, 1060.0), (2680.0, 1290.0), (2920.0, 1860.0), (2680.0, 2430.0),
            (2120.0, 2660.0), (1560.0, 2430.0), (1320.0, 1860.0), (1560.0, 1290.0),
        ]
        ring_sts = []
        for idx, (x, y) in enumerate(oct_pts):
            st = Station.objects.create(code=f"zf-r-{idx}", name=f"R {idx}", x=x, y=y, lat=19.42, lng=-99.14)
            ring_sts.append(st)
            LineStation.objects.create(line=line_a, station=st, sequence=idx, branch="main")

        # Línea interior horizontal + diagonal exacta a 45° conectada a los extremos del anillo
        l_int = TransitLine.objects.create(
            code="INT",
            name="Interior Recta",
            route_title="Interior",
            color="#D9232E",
            text_color="#FFFFFF",
            network_type="metro",
            line_subtype="convencional",
        )
        st_in1 = Station.objects.create(code="zf-in-1", name="In 1", x=1450.0, y=1860.0, lat=19.42, lng=-99.14)
        st_in2 = Station.objects.create(code="zf-in-2", name="In 2", x=2120.0, y=1860.0, lat=19.42, lng=-99.14)
        st_in3 = Station.objects.create(code="zf-in-3", name="In 3", x=2620.0, y=1360.0, lat=19.42, lng=-99.14)
        LineStation.objects.create(line=l_int, station=ring_sts[6], sequence=0, branch="main")
        LineStation.objects.create(line=l_int, station=st_in1, sequence=1, branch="main")
        LineStation.objects.create(line=l_int, station=st_in2, sequence=2, branch="main")
        LineStation.objects.create(line=l_int, station=st_in3, sequence=3, branch="main")
        LineStation.objects.create(line=l_int, station=ring_sts[1], sequence=4, branch="main")

        res_a = circularize_circular_line(line_a, morph_neighbors=True, adapt_branches=True, rectify_interior=True, expand_ring=True, persist=True)
        assert res_a["rectified_interior_count"] == 0  # El interior ya era recto, no se tocó

        st_in1.refresh_from_db()
        st_in2.refresh_from_db()
        st_in3.refresh_from_db()
        assert (st_in1.x, st_in1.y) == (1450.0, 1860.0)
        assert (st_in2.x, st_in2.y) == (2120.0, 1860.0)
        assert (st_in3.x, st_in3.y) == (2620.0, 1360.0)

        # --- Caso B: Simular deformación ojo de pez previa (~12°) fuera del núcleo con anillo ya circular ---
        # Mantener st_in2 en el núcleo y torcer st_in1 y st_in3 (en la corona exterior del interior) fuera de ejes 0°/45°/90°
        st_in1.x, st_in1.y = 1450.0, 1995.0  # ~11.4° respecto a (2120, 1860)
        st_in1.save()
        st_in3.x, st_in3.y = 2620.0, 1480.0  # desviado de la diagonal 45° (2620, 1360)
        st_in3.save()
        r_before = res_a["radius"]

        res_b = circularize_circular_line(line_a, morph_neighbors=True, adapt_branches=True, rectify_interior=True, expand_ring=True, persist=True)
        assert res_b["rectified_interior_count"] >= 3
        assert res_b["radius"] > r_before

        st_in1.refresh_from_db()
        st_in2.refresh_from_db()
        st_in3.refresh_from_db()

        dev_12 = _octilinear_deviation_deg(st_in2.x - st_in1.x, st_in2.y - st_in1.y)
        dev_23 = _octilinear_deviation_deg(st_in3.x - st_in2.x, st_in3.y - st_in2.y)
        assert dev_12 <= 0.5
        assert dev_23 <= 0.5
        assert LineStation.objects.filter(line=l_int).count() == 5
