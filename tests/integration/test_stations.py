"""
Pruebas de Integración para Creación y Actualización de Estaciones.
Cubre el ciclo de vida del recurso Estación, validaciones de ingeniería,
estaciones huérfanas, asignación multilínea e integridad de nombres.
"""

import json
import pytest
from network.models import Station, TransitLine, LineStation
from network.views import ALLOWED_ICON_TAGS


@pytest.mark.integration
class TestStationCreationEndpoint:
    """Verifica el endpoint POST /api/stations/create/."""

    def test_create_station_valid_payload_success(self, api_client, db):
        """Verifica la creación exitosa de una estación con cálculo automático de coordenadas geográficas."""
        payload = {
            "name": "Estación Juárez Central",
            "x": 2500.0,
            "y": 1800.0,
            "infrastructure_type": "elevado",
            "operational_status": "operational",
            "depth_meters": 12.5,
            "platform_type": "lateral",
            "platform_count": 2,
            "has_psd": True,
            "icon_tags": ["aeropuerto", "centro_modal"],
        }
        resp = api_client.post(
            "/api/stations/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        st_data = data["station"]
        assert st_data["name"] == "Estación Juárez Central"
        assert st_data["x"] == 2500.0
        assert st_data["y"] == 1800.0
        assert st_data["lat"] is not None
        assert st_data["lng"] is not None
        assert st_data["is_user_created"] is True
        assert st_data["icon_tags"] == ["aeropuerto", "centro_modal"]

        # Verificar persistencia en base de datos
        station = Station.objects.get(id=st_data["id"])
        assert station.name == "Estación Juárez Central"
        assert station.is_user_created is True
        assert station.depth_meters == 12.5

    def test_create_station_name_is_mandatory(self, api_client, db):
        """Verifica que el nombre de la estación sea obligatorio y rechace cadenas vacías, espacios o campo ausente."""
        for empty_payload in [{"name": "", "x": 2000.0, "y": 1500.0},
                              {"name": "   ", "x": 2000.0, "y": 1500.0},
                              {"x": 2000.0, "y": 1500.0}]:
            resp = api_client.post(
                "/api/stations/create/",
                data=json.dumps(empty_payload),
                content_type="application/json",
            )
            assert resp.status_code == 400
            assert "error" in resp.json()
            assert "El nombre de la estación es obligatorio" in resp.json()["error"]

        assert Station.objects.count() == 0

    def test_create_orphan_station_without_lines(self, api_client, seeded_network):
        """Verifica que el editor permita crear estaciones huérfanas (lines: []) útiles para planificación."""
        payload = {
            "name": "Estación Huérfana Futurista",
            "x": 3500.0,
            "y": 2500.0,
            "lines": [],
        }
        resp = api_client.post(
            "/api/stations/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        st_id = resp.json()["station"]["id"]

        # Verificar que /api/network/ la devuelva con arreglo de líneas vacío
        resp_net = api_client.get("/api/network/")
        assert resp_net.status_code == 200
        net_data = resp_net.json()
        st_net = next((s for s in net_data["stations"] if s["id"] == st_id), None)
        assert st_net is not None
        assert st_net["lines"] == []
        assert st_net["is_transfer"] is False

    def test_create_station_assigned_to_single_line(self, api_client, minimal_network):
        """Verifica que crear una estación asignada a una línea cree su LineStation al final de la secuencia."""
        line_1 = minimal_network["line_1"]
        initial_count = LineStation.objects.filter(line=line_1).count()

        payload = {
            "name": "Estación Extremo Línea 1",
            "lines": ["1"],
        }
        resp = api_client.post(
            "/api/stations/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        st_id = resp.json()["station"]["id"]

        # Verificar LineStation creado
        ls = LineStation.objects.get(line=line_1, station_id=st_id)
        assert ls.sequence == initial_count
        assert ls.branch == "main"

        line_1.refresh_from_db()
        assert line_1.declared_stations_count == initial_count + 1

    def test_create_station_assigned_to_multiple_lines_marks_transfer(self, api_client, minimal_network):
        """Verifica que asignar una estación a 2 o más líneas durante su creación marque is_transfer=True."""
        line_1 = minimal_network["line_1"]
        line_2 = minimal_network["line_2"]

        payload = {
            "name": "Estación Intermodal Cruce",
            "lines": ["1", "2"],
        }
        resp = api_client.post(
            "/api/stations/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        st_data = resp.json()["station"]
        assert st_data["is_transfer"] is True
        assert sorted(st_data["lines"]) == ["1", "2"]

        station = Station.objects.get(id=st_data["id"])
        assert station.is_transfer is True
        assert LineStation.objects.filter(station=station).count() == 2

    def test_create_station_duplicate_code_handled_without_crashing(self, api_client, station_factory):
        """Si se proporciona un código ya existente, el backend debe evitar colisión asignando sufijo único."""
        existing = station_factory(code="st-existente", name="Existente")

        payload = {
            "code": "st-existente",
            "name": "Segunda Estación con Código Repetido",
        }
        resp = api_client.post(
            "/api/stations/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        new_code = resp.json()["station"]["code"]
        assert new_code != "st-existente"
        assert new_code.startswith("st-existente-")
        assert Station.objects.filter(code=new_code).exists()


@pytest.mark.integration
class TestStationUpdateEndpoint:
    """Verifica el endpoint POST /api/stations/<station_id>/update/."""

    def test_update_station_coordinates_recomputes_latlng(self, api_client, station_factory):
        """Verifica que actualizar (x, y) actualice latitud y longitud geográficas."""
        station = station_factory(x=1000.0, y=1000.0)
        old_lat, old_lng = station.lat, station.lng

        resp = api_client.post(
            f"/api/stations/{station.id}/update/",
            data=json.dumps({"x": 2500.0, "y": 3000.0}),
            content_type="application/json",
        )
        assert resp.status_code == 200
        station.refresh_from_db()
        assert station.x == 2500.0
        assert station.y == 3000.0
        assert station.lat != old_lat
        assert station.lng != old_lng
        assert station.is_custom_modified is True

    def test_update_station_preserves_custom_waypoints_of_segments(self, api_client, minimal_network):
        """
        Regla crítica: Mover una estación NO debe resetear ni borrar los waypoints
        personalizados trazados por el usuario en los tramos adyacentes.
        """
        ls = minimal_network["ls_1_0"]
        ls.waypoints = [[1100.0, 1050.0], [1200.0, 1080.0]]
        ls.save(update_fields=["waypoints"])

        st = minimal_network["st_alfa"]
        resp = api_client.post(
            f"/api/stations/{st.id}/update/",
            data=json.dumps({"x": st.x + 20.0, "y": st.y + 15.0}),
            content_type="application/json",
        )
        assert resp.status_code == 200
        ls.refresh_from_db()
        assert ls.waypoints == [[1100.0, 1050.0], [1200.0, 1080.0]]

    def test_update_station_icon_tags_validation(self, api_client, station_factory):
        """Valida que icon_tags solo acepte etiquetas permitidas y descarte las no reconocidas."""
        station = station_factory()
        payload = {
            "icon_tags": [
                "aeropuerto",
                "parque",
                "etiqueta_invalida_inventada",
                "zona_cultural",
                "aeropuerto",  # duplicado
            ]
        }
        resp = api_client.post(
            f"/api/stations/{station.id}/update/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        station.refresh_from_db()
        assert set(station.icon_tags) == {"aeropuerto", "parque", "zona_cultural"}
        assert "etiqueta_invalida_inventada" not in station.icon_tags

    def test_update_station_terminal_lines_validation(self, api_client, minimal_network):
        """Valida que terminal_lines solo admita códigos de línea que existan realmente."""
        st = minimal_network["st_alfa"]
        payload = {
            "terminal_lines": ["1", "999_NO_EXISTE", "2"],
        }
        resp = api_client.post(
            f"/api/stations/{st.id}/update/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        st.refresh_from_db()
        assert set(st.terminal_lines) == {"1", "2"}
        assert "999_NO_EXISTE" not in st.terminal_lines
        assert st.is_terminal is True

    def test_update_station_syncs_infrastructure_to_line_stations(self, api_client, minimal_network):
        """Verifica que cambiar infraestructura o estado en la estación sincronice sus registros LineStation."""
        st = minimal_network["st_alfa"]
        ls = minimal_network["ls_1_0"]
        assert ls.segment_infrastructure == "subterraneo"

        resp = api_client.post(
            f"/api/stations/{st.id}/update/",
            data=json.dumps({
                "infrastructure_type": "elevado",
                "operational_status": "construction",
                "depth_meters": 14.0,
            }),
            content_type="application/json",
        )
        assert resp.status_code == 200
        ls.refresh_from_db()
        assert ls.segment_infrastructure == "elevado"
        assert ls.segment_status == "construction"
        assert ls.depth_meters == 14.0

    def test_station_retains_clean_name_without_corrupted_selector_suffixes(self, api_client, station_factory):
        """
        Requisito de interfaz limpia: Las estaciones deben conservar su nombre exacto
        sin sufijos como ' (1)' o ' (8/9/19/S5)' provenientes del selector erróneo.
        """
        station = station_factory(name="Felipe Escamilla")
        resp = api_client.post(
            f"/api/stations/{station.id}/update/",
            data=json.dumps({
                "name": "Felipe Escamilla",
                "icon_tags": ["terminal"],
            }),
            content_type="application/json",
        )
        assert resp.status_code == 200
        station.refresh_from_db()
        assert station.name == "Felipe Escamilla"
        assert "(" not in station.name
        assert ")" not in station.name

    def test_create_extra_station_connects_to_closest_interior_segment_even_beyond_75px(self, api_client, line_factory, station_factory):
        """
        Regresión crítica: al agregar una estación extra a una línea existente cerca de un tramo
        intermedio (incluso a > 75 px de distancia perpendicular), debe insertarse en el tramo
        más cercano y NO conectarse con la estación terminal lejana.
        """
        ln = line_factory(code="EX1", name="Línea Extra 1")
        s0 = station_factory(code="ex-0", name="Origen EX1", x=1000.0, y=1000.0, is_terminal=True, terminal_lines=["EX1"])
        s1 = station_factory(code="ex-1", name="Centro EX1", x=1500.0, y=1000.0)
        s2 = station_factory(code="ex-2", name="Paso EX1", x=2000.0, y=1000.0)
        s3 = station_factory(code="ex-3", name="Terminal Lejana EX1", x=3000.0, y=1000.0, is_terminal=True, terminal_lines=["EX1"])
        for idx, st in enumerate([s0, s1, s2, s3]):
            LineStation.objects.create(line=ln, station=st, sequence=idx, branch="main")

        # Ubicada a 140 px perpendicular del tramo Centro(1500,1000) -> Paso(2000,1000)
        resp = api_client.post(
            "/api/stations/create/",
            data=json.dumps({
                "name": "Estación Extra Cercana",
                "x": 1720.0,
                "y": 1140.0,
                "lines": ["EX1"],
            }),
            content_type="application/json",
        )
        assert resp.status_code == 200
        new_id = resp.json()["station"]["id"]

        ordered_ids = list(
            LineStation.objects.filter(line=ln, branch="main")
            .order_by("sequence")
            .values_list("station_id", flat=True)
        )
        assert ordered_ids == [s0.id, s1.id, new_id, s2.id, s3.id]

    def test_weather_edomex_norte_endpoint_returns_valid_protocol(self, api_client, db):
        """Verifica que /api/weather/edomex-norte/ entregue clima y protocolo de frenado/velocidad para Ciudad de Ámbaro."""
        resp = api_client.get("/api/weather/edomex-norte/")
        assert resp.status_code == 200
        data = resp.json()
        assert data["city"] == "Ciudad de Ámbaro"
        assert "Ciudad de Ámbaro" in data["location"]
        assert "Norte del Estado de México" in data["location"]
        assert data["timezone"] == "America/Mexico_City"
        assert "protocol" in data
        assert "braking_multiplier" in data["protocol"]
        assert "surface_speed_factor" in data["protocol"]
        assert "elevated_speed_factor" in data["protocol"]

    def test_simulate_alert_excludes_weather_category_and_uses_real_entities(self, api_client, minimal_network):
        """Verifica que la simulación aleatoria genere incidentes operativos no climáticos."""
        resp = api_client.post("/api/alerts/simulate/", data=json.dumps({}), content_type="application/json")
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert data["alert"]["category"] != "weather"
        assert data["alert"]["line_code"] in {"1", "2"}
        assert isinstance(data["alert"]["auto_resolve_seconds"], int)

    def test_alert_force_resolve_and_auto_expire_on_network_fetch(self, api_client, minimal_network):
        """
        Verifica que force_resolve resuelva idempotente una alerta y que GET /api/network/
        resuelva automáticamente alertas operativas vencidas manteniendo alertas climáticas activas.
        """
        from datetime import timedelta
        from django.utils import timezone
        from network.models import OperationalAlert

        line_1 = minimal_network["line_1"]
        op_alert = OperationalAlert.objects.create(
            title="Falla señalización vencida",
            description="Debe auto-resolverse al expirar.",
            severity="warning",
            category="signaling",
            line=line_1,
            speed_factor=0.7,
            delay_seconds=45,
            is_active=True,
        )
        # 1. force_resolve es idempotente
        r1 = api_client.post(
            f"/api/alerts/{op_alert.id}/toggle/",
            data=json.dumps({"force_resolve": True}),
            content_type="application/json",
        )
        assert r1.status_code == 200
        assert r1.json()["is_active"] is False

        r2 = api_client.post(
            f"/api/alerts/{op_alert.id}/toggle/",
            data=json.dumps({"force_resolve": True}),
            content_type="application/json",
        )
        assert r2.status_code == 200
        assert r2.json()["is_active"] is False

        # 2. Alerta operativa antigua se auto-resuelve en /api/network/, clima NO
        expired_alert = OperationalAlert.objects.create(
            title="Retraso antiguo Línea 1",
            description="Debe cerrarse automáticamente tras exceder TTL.",
            severity="warning",
            category="signaling",
            line=line_1,
            speed_factor=0.75,
            delay_seconds=30,
            is_active=True,
        )
        weather_alert = OperationalAlert.objects.create(
            title="Lluvia persistente EdoMex",
            description="Permanece activa mientras dure la condición climática.",
            severity="warning",
            category="weather",
            line=line_1,
            speed_factor=0.72,
            delay_seconds=25,
            is_active=True,
        )
        old_dt = timezone.now() - timedelta(minutes=5)
        OperationalAlert.objects.filter(id__in=[expired_alert.id, weather_alert.id]).update(created_at=old_dt)

        net_resp = api_client.get("/api/network/")
        assert net_resp.status_code == 200

        expired_alert.refresh_from_db()
        weather_alert.refresh_from_db()
        assert expired_alert.is_active is False
        assert expired_alert.severity == "resolved"
        assert weather_alert.is_active is True

    def test_update_station_specific_correspondence_construction_without_affecting_other_lines(
        self, api_client, minimal_network, tmp_path, monkeypatch
    ):
        """
        En una estación de correspondencia (Beta: Línea 1 y Línea 2), poner en construcción
        únicamente la correspondencia con Línea 2 debe actualizar solo ese LineStation,
        mantener Línea 1 operativa, recalcular operational_stations_count y persistir en capa de usuario.
        """
        from network import seed

        layer_path = tmp_path / "user_network_edits.json"
        monkeypatch.setattr(seed, "RUTA_USER_EDITS_JSON", layer_path)

        st_beta = minimal_network["st_beta"]
        line_1 = minimal_network["line_1"]
        line_2 = minimal_network["line_2"]

        LineStation.objects.create(
            line=line_2,
            station=st_beta,
            sequence=2,
            branch="main",
            segment_infrastructure="subterraneo",
            segment_status="operational",
        )
        st_beta.is_transfer = True
        st_beta.save(update_fields=["is_transfer"])

        resp = api_client.post(
            f"/api/stations/{st_beta.id}/update/",
            data=json.dumps({
                "target_line_code": line_2.code,
                "correspondence_status": "construction",
            }),
            content_type="application/json",
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert data["station"]["line_statuses"][line_1.code] == "operational"
        assert data["station"]["line_statuses"][line_2.code] == "construction"

        ls_1 = LineStation.objects.get(line=line_1, station=st_beta)
        ls_2 = LineStation.objects.get(line=line_2, station=st_beta)
        assert ls_1.segment_status == "operational"
        assert ls_2.segment_status == "construction"

        line_1.refresh_from_db()
        line_2.refresh_from_db()
        assert line_1.operational_stations_count == 2
        assert line_2.operational_stations_count == 2

        # Verificar en GET /api/network/
        net_resp = api_client.get("/api/network/")
        assert net_resp.status_code == 200
        beta_payload = next(s for s in net_resp.json()["stations"] if s["id"] == st_beta.id)
        assert beta_payload["line_statuses"] == {line_1.code: "operational", line_2.code: "construction"}

        # También soportar line_statuses dict para reactivar o cambiar múltiples correspondencias
        resp2 = api_client.post(
            f"/api/stations/{st_beta.id}/update/",
            data=json.dumps({"line_statuses": {line_2.code: "operational", line_1.code: "construction"}}),
            content_type="application/json",
        )
        assert resp2.status_code == 200
        ls_1.refresh_from_db()
        ls_2.refresh_from_db()
        assert ls_1.segment_status == "construction"
        assert ls_2.segment_status == "operational"

        # Estado inválido debe devolver 400
        resp_bad = api_client.post(
            f"/api/stations/{st_beta.id}/update/",
            data=json.dumps({"target_line_code": line_2.code, "correspondence_status": "estado_invalido"}),
            content_type="application/json",
        )
        assert resp_bad.status_code == 400

