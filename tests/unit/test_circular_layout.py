"""
Pruebas Unitarias para la Transformación Circular estilo Metro de Moscú (Koltsevaya).
Verifica:
1. Conservación estricta del orden y secuencia de las paradas.
2. Proyección exacta sobre circunferencia de radio R.
3. Ajuste suave de estaciones vecinas preservando el núcleo central (CBD) sin colisiones.
"""

import math
import pytest
from network.models import TransitLine, Station, LineStation
from network.circular_layout import circularize_circular_line, _smoothstep_radial_morph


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
