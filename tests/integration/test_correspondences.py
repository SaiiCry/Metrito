"""
Pruebas de Integración para el Módulo de Correspondencias y Transbordos.
Verifica:
- POST /api/correspondences/create/
- Reglas de correspondencia entre distintas líneas.
- Rechazo estricto de transferencias intra-línea y auto-correspondencia.
- Preservación de nombres limpios sin sufijos de selectores.
- Reciprocidad en terminal_lines (con xfail documentado según especificación).
"""

import json
import pytest
from network.models import Station, TransitLine, LineStation


@pytest.mark.integration
class TestCorrespondencesEndpoint:
    """Verifica la creación y validación de correspondencias de transbordo."""

    def test_create_correspondence_between_two_stations_different_lines(self, api_client, minimal_network):
        """
        Escenario 2: Conectar dos estaciones existentes de líneas distintas como nodo de transferencia.
        - st_alfa (Línea 1) y st_gamma (Línea 2)
        - Ambas quedan con is_transfer=True
        - LineStation.correspondences_text se sincroniza a '1/2'
        """
        st_alfa = minimal_network["st_alfa"]
        st_gamma = minimal_network["st_gamma"]

        payload = {
            "station_id": st_alfa.id,
            "station_id_2": st_gamma.id,
        }
        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert data["is_transfer"] is True
        assert data["combined_lines"] == ["1", "2"]

        st_alfa.refresh_from_db()
        st_gamma.refresh_from_db()
        assert st_alfa.is_transfer is True
        assert st_gamma.is_transfer is True

        # Verificar correspondences_text en los segmentos
        for st in [st_alfa, st_gamma]:
            for ls in LineStation.objects.filter(station=st):
                assert ls.correspondences_text == "1/2"

    def test_create_correspondence_assigning_station_to_new_line(self, api_client, minimal_network):
        """
        Escenario 1: Asignar una estación existente a una nueva línea destino.
        - st_alfa (pertenece a Línea 1) se conecta a Línea 2.
        - Se crea LineStation en Línea 2.
        - st_alfa.is_transfer = True.
        - correspondences_text = '1/2'.
        """
        st_alfa = minimal_network["st_alfa"]
        line_2 = minimal_network["line_2"]

        payload = {
            "station_id": st_alfa.id,
            "target_line_code": line_2.code,
        }
        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert data["is_transfer"] is True
        assert data["served_lines"] == ["1", "2"]

        st_alfa.refresh_from_db()
        assert st_alfa.is_transfer is True
        assert LineStation.objects.filter(line=line_2, station=st_alfa).exists()

    def test_reject_intra_line_correspondence_same_station_target_line(self, api_client, minimal_network):
        """Rechaza intentar crear correspondencia de una estación con la línea a la que YA pertenece."""
        st_alfa = minimal_network["st_alfa"]  # Ya pertenece a Línea 1

        payload = {
            "station_id": st_alfa.id,
            "target_line_code": "1",
        }
        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 400
        assert "No se puede crear correspondencia entre la misma línea" in resp.json()["error"]

    def test_reject_intra_line_correspondence_two_stations_same_sole_line(self, api_client, minimal_network):
        """Rechaza intentar crear correspondencia entre dos estaciones que pertenecen únicamente a la misma línea."""
        st_alfa = minimal_network["st_alfa"]  # Línea 1
        st_beta = minimal_network["st_beta"]    # Línea 1

        payload = {
            "station_id": st_alfa.id,
            "station_id_2": st_beta.id,
        }
        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 400
        assert "No se puede crear correspondencia entre la misma línea" in resp.json()["error"]

    def test_reject_correspondence_station_with_itself(self, api_client, minimal_network):
        """Rechaza intentar crear correspondencia de una estación consigo misma."""
        st_alfa = minimal_network["st_alfa"]

        payload = {
            "station_id": st_alfa.id,
            "station_id_2": st_alfa.id,
        }
        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 400
        assert "No se puede crear correspondencia de una estación consigo misma" in resp.json()["error"]

    def test_reject_correspondence_insufficient_or_non_existent_entities(self, api_client, minimal_network):
        """Verifica rechazo con 400 cuando faltan datos o las entidades no existen."""
        # Estación inexistente con target_line
        resp1 = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({"station_id": 999999, "target_line_code": "1"}),
            content_type="application/json",
        )
        assert resp1.status_code == 400
        assert "La estación no existe" in resp1.json()["error"]

        # Línea inexistente
        resp2 = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({"station_id": minimal_network["st_alfa"].id, "target_line_code": "LINEA_FANTASMA"}),
            content_type="application/json",
        )
        assert resp2.status_code == 400
        assert "no existe" in resp2.json()["error"]

        # Parámetros insuficientes
        resp3 = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({"description": "sin estaciones ni lineas"}),
            content_type="application/json",
        )
        assert resp3.status_code == 400
        assert "Parámetros insuficientes" in resp3.json()["error"]

    def test_correspondence_preserves_clean_station_names_without_modal_artifacts(self, api_client, minimal_network):
        """
        Requisito UI / Integridad: La creación libre de correspondencias basada en IDs
        no debe alterar el nombre de las estaciones con sufijos espurios tipo ' (1)'.
        """
        st_alfa = minimal_network["st_alfa"]
        st_gamma = minimal_network["st_gamma"]
        assert st_alfa.name == "Alfa"
        assert st_gamma.name == "Gamma"

        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({"station_id": st_alfa.id, "station_id_2": st_gamma.id}),
            content_type="application/json",
        )
        assert resp.status_code == 200

        st_alfa.refresh_from_db()
        st_gamma.refresh_from_db()
        assert st_alfa.name == "Alfa"
        assert st_gamma.name == "Gamma"
        assert "(" not in st_alfa.name
        assert "(" not in st_gamma.name

    def test_correspondence_reciprocity_in_terminal_lines(self, api_client, minimal_network):
        """
        Regla de negocio: 'Las correspondencias deben ser recíprocas en terminal_lines'.
        Si la estación Alfa es terminal de la Línea 1 (terminal_lines=['1']) y la estación Gamma
        es terminal de la Línea 2 (terminal_lines=['2']), al vincularlas en correspondencia
        ambas deben reflejar de forma recíproca las líneas terminales correspondientes.
        """
        st_alfa = minimal_network["st_alfa"]
        st_gamma = minimal_network["st_gamma"]
        st_alfa.terminal_lines = ["1"]
        st_alfa.is_terminal = True
        st_alfa.save(update_fields=["terminal_lines", "is_terminal"])

        st_gamma.terminal_lines = ["2"]
        st_gamma.is_terminal = True
        st_gamma.save(update_fields=["terminal_lines", "is_terminal"])

        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({"station_id": st_alfa.id, "station_id_2": st_gamma.id}),
            content_type="application/json",
        )
        assert resp.status_code == 200

        st_alfa.refresh_from_db()
        st_gamma.refresh_from_db()

        # Comportamiento esperado por la regla de negocio:
        assert set(st_alfa.terminal_lines) == {"1", "2"}
        assert set(st_gamma.terminal_lines) == {"1", "2"}

    def test_correspondence_root_url_and_line_alias(self, api_client, minimal_network):
        """Verifica que /api/correspondences/ acepte prefijos como 'Línea 2' y funcione vía endpoint raíz."""
        st_beta = minimal_network["st_beta"]
        payload = {
            "station_id": st_beta.id,
            "target_line_code": "Línea 2",
        }
        resp = api_client.post(
            "/api/correspondences/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        assert resp.json()["ok"] is True
        st_beta.refresh_from_db()
        assert st_beta.is_transfer is True

    def test_remove_correspondence_disconnects_line_and_resets_transfer(self, api_client, minimal_network):
        """Verifica que action='remove' desconecte la estación de la línea y actualice is_transfer adecuadamente."""
        st_alfa = minimal_network["st_alfa"]
        line_2 = minimal_network["line_2"]

        # 1. Agregar a Línea 2
        resp_add = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({"station_id": st_alfa.id, "target_line_code": line_2.code}),
            content_type="application/json",
        )
        assert resp_add.status_code == 200
        st_alfa.refresh_from_db()
        assert st_alfa.is_transfer is True

        # 2. Desconectar de Línea 2 con action='remove'
        resp_rm = api_client.post(
            "/api/correspondences/",
            data=json.dumps({
                "action": "remove",
                "station_id": st_alfa.id,
                "target_line_code": line_2.code,
            }),
            content_type="application/json",
        )
        assert resp_rm.status_code == 200
        data_rm = resp_rm.json()
        assert data_rm["ok"] is True
        assert data_rm["removed"] is True

        st_alfa.refresh_from_db()
        # Solo pertenece a Línea 1 nuevamente, por lo que no es de transferencia
        assert st_alfa.is_transfer is False
        assert not LineStation.objects.filter(line=line_2, station=st_alfa).exists()

    def test_create_multiple_correspondences_at_once_success(self, api_client, minimal_network, line_factory):
        """
        Permite vincular más de una correspondencia simultáneamente mediante target_line_codes.
        Verifica que se creen los LineStation en cada línea, se marque is_transfer y se sincronice correspondences_text.
        """
        st_alfa = minimal_network["st_alfa"]  # Ya en Línea 1
        l3 = line_factory(code="3", name="Línea 3", color="#10B981")
        l4 = line_factory(code="4", name="Línea 4", color="#F59E0B")
        l5 = line_factory(code="5", name="Línea 5", color="#8B5CF6")

        payload = {
            "station_id": st_alfa.id,
            "target_line_codes": ["3", "4", "5"],
        }
        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps(payload),
            content_type="application/json",
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert data["is_transfer"] is True
        assert set(data["added_lines"]) == {"3", "4", "5"}
        assert set(data["served_lines"]) == {"1", "3", "4", "5"}
        assert data["total_lines_count"] == 4

        st_alfa.refresh_from_db()
        assert st_alfa.is_transfer is True
        for code in ["1", "3", "4", "5"]:
            assert LineStation.objects.filter(station=st_alfa, line__code=code).exists()

    def test_enforce_maximum_10_correspondences_per_station(self, api_client, minimal_network, line_factory):
        """
        Regla de negocio: Una estación puede tener un máximo de 10 correspondencias/líneas.
        - Se permite conectar hasta 10 líneas.
        - Intentar agregar una 11va línea es rechazado con status 400 y mensaje descriptivo.
        """
        st_alfa = minimal_network["st_alfa"]  # Ya en Línea 1 (1 línea)
        line_2 = minimal_network["line_2"]    # Línea 2 ya existe (código '2')

        # Crear 8 líneas adicionales para llegar a 10 (Línea 2 + L3..L10)
        line_codes = [line_2.code]
        for i in range(3, 11):
            code = str(i)
            line_factory(code=code, name=f"Línea {code}")
            line_codes.append(code)

        # Conectar las 9 líneas adicionales en batch -> Total 10 líneas
        resp_batch = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({"station_id": st_alfa.id, "target_line_codes": line_codes}),
            content_type="application/json",
        )
        assert resp_batch.status_code == 200
        data_batch = resp_batch.json()
        assert data_batch["total_lines_count"] == 10
        assert len(data_batch["served_lines"]) == 10

        # Crear la 11va línea (L11)
        line_factory(code="11", name="Línea 11")

        # Intentar conectar la 11va línea debe ser rechazado
        resp_overflow = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({"station_id": st_alfa.id, "target_line_code": "11"}),
            content_type="application/json",
        )
        assert resp_overflow.status_code == 400
        err_msg = resp_overflow.json()["error"]
        assert "Límite alcanzado" in err_msg or "máximo permitido de 10 correspondencias" in err_msg
        assert not LineStation.objects.filter(station=st_alfa, line__code="11").exists()

    def test_create_and_delete_transfer_corridor_between_distant_stations(self, api_client, minimal_network):
        """
        Verifica la creación y eliminación de pasillos de correspondencia peatonal
        entre estaciones lejanas de distintas líneas.
        """
        st_alfa = minimal_network["st_alfa"]
        st_gamma = minimal_network["st_gamma"]

        # Crear pasillo de correspondencia
        resp = api_client.post(
            "/api/corridors/create/",
            data=json.dumps({"station_id": st_alfa.id, "station_id_2": st_gamma.id}),
            content_type="application/json",
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert "corridor" in data
        assert data["corridor"]["station1_id"] == st_alfa.id
        assert data["corridor"]["station2_id"] == st_gamma.id
        assert data["corridor"]["distance_m"] > 0
        corr_id = data["corridor"]["id"]

        # Verificar en api_network_data
        net_resp = api_client.get("/api/network/")
        assert net_resp.status_code == 200
        net_data = net_resp.json()
        assert "transfer_corridors" in net_data
        assert any(c["id"] == corr_id for c in net_data["transfer_corridors"])

        # Eliminar pasillo
        del_resp = api_client.post(
            "/api/corridors/delete/",
            data=json.dumps({"corridor_id": corr_id}),
            content_type="application/json",
        )
        assert del_resp.status_code == 200
        assert del_resp.json()["ok"] is True

        # Verificar que ya no está en api_network_data
        net_resp2 = api_client.get("/api/network/")
        net_data2 = net_resp2.json()
        assert not any(c["id"] == corr_id for c in net_data2["transfer_corridors"])
    def test_create_corridor_with_from_to_station_id_keys(self, api_client, minimal_network):
        """
        Verifica que api_create_transfer_corridor acepte from_station_id y to_station_id,
        retorne claves consistentes y normalizadas, y sincronice transbordos entre líneas separadas.
        """
        st_alfa = minimal_network["st_alfa"]    # Línea 1
        st_gamma = minimal_network["st_gamma"]  # Línea 2

        resp = api_client.post(
            "/api/corridors/create/",
            data=json.dumps({
                "from_station_id": st_alfa.id,
                "to_station_id": st_gamma.id,
                "distance_meters": 120.0,
                "walking_minutes": 2,
            }),
            content_type="application/json",
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert "corridor" in data
        c = data["corridor"]
        assert c["station1_id"] == st_alfa.id
        assert c["station2_id"] == st_gamma.id
        assert c["from_station_id"] == st_alfa.id
        assert c["to_station_id"] == st_gamma.id
        assert c["distance_meters"] == 120.0
        assert c["walking_minutes"] == 2

        st_alfa.refresh_from_db()
        st_gamma.refresh_from_db()
        assert st_alfa.is_transfer is True
        assert st_gamma.is_transfer is True

        # Limpiar eliminando pasillo creado en prueba
        del_resp = api_client.post(
            "/api/corridors/delete/",
            data=json.dumps({"corridor_id": c["id"]}),
            content_type="application/json",
        )
        assert del_resp.status_code == 200

    def test_correspondence_inserts_near_closest_station_not_terminal(self, api_client, line_factory, station_factory):
        """
        Regresión crítica: al agregar una correspondencia de una estación hacia otra línea,
        debe insertarse junto al tramo/estación más cercana geográficamente y NO conectarse
        con la estación terminal ni marcarse como terminal.
        """
        l1 = line_factory(code="C1", name="Línea C1", route_title="Norte – Sur")
        l2 = line_factory(code="C2", name="Línea C2", route_title="Oeste – Este")

        # Línea C1 tiene 4 estaciones: (1000, 1000) -> (1400, 1000) -> (1800, 1000) -> (2600, 1000) [Terminal]
        s1_0 = station_factory(code="c1-0", name="C1 Inicio", x=1000.0, y=1000.0, is_terminal=True, terminal_lines=["C1"])
        s1_1 = station_factory(code="c1-1", name="C1 Medio A", x=1400.0, y=1000.0)
        s1_2 = station_factory(code="c1-2", name="C1 Medio B", x=1800.0, y=1000.0)
        s1_3 = station_factory(code="c1-3", name="C1 Terminal Lejana", x=2600.0, y=1000.0, is_terminal=True, terminal_lines=["C1"])

        for idx, st in enumerate([s1_0, s1_1, s1_2, s1_3]):
            LineStation.objects.create(line=l1, station=st, sequence=idx, branch="main")

        # Estación de C2 ubicada muy cerca del tramo entre Medio A (1400, 1000) y Medio B (1800, 1000)
        st_c2_mid = station_factory(code="c2-mid", name="C2 Cruce Intermedio", x=1560.0, y=1090.0)
        LineStation.objects.create(line=l2, station=st_c2_mid, sequence=0, branch="main")

        resp = api_client.post(
            "/api/correspondences/create/",
            data=json.dumps({
                "station_id": st_c2_mid.id,
                "target_line_code": "C1",
            }),
            content_type="application/json",
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True

        st_c2_mid.refresh_from_db()
        assert st_c2_mid.is_transfer is True
        assert st_c2_mid.is_terminal is False
        assert "C1" not in (st_c2_mid.terminal_lines or [])

        ordered_ids = list(
            LineStation.objects.filter(line=l1, branch="main")
            .order_by("sequence")
            .values_list("station_id", flat=True)
        )
        # Debe insertarse entre s1_1 (idx 1) y s1_2 (idx 2), nunca al final después de s1_3
        assert ordered_ids == [s1_0.id, s1_1.id, st_c2_mid.id, s1_2.id, s1_3.id]

    def test_corridor_auto_snap_construction_status_and_align_all(self, api_client, minimal_network):
        """
        Verifica:
        1. POST /api/corridors/create/ aplica snap octilineal automático (0°/45°/90°) cuando las estaciones no están alineadas.
        2. POST /api/corridors/update/ permite poner en construcción un pasillo, cambiar waypoints y re-alinear en modos octilinear/orthogonal.
        3. align_all=True auto-alinea todos los pasillos existentes y rechaza estados inválidos/no existentes.
        """
        st_alfa = minimal_network["st_alfa"]
        st_gamma = minimal_network["st_gamma"]
        st_alfa.x, st_alfa.y = 2100.0, 1800.0
        st_alfa.save(update_fields=["x", "y"])
        st_gamma.x, st_gamma.y = 2250.0, 2000.0
        st_gamma.save(update_fields=["x", "y"])

        # 1. Crear con snap automático
        resp = api_client.post(
            "/api/corridors/create/",
            data=json.dumps({"station_id": st_alfa.id, "station_id_2": st_gamma.id}),
            content_type="application/json",
        )
        assert resp.status_code == 200
        corr = resp.json()["corridor"]
        corr_id = corr["id"]
        assert corr["status"] == "operational"
        assert len(corr["waypoints"]) == 1
        wx, wy = corr["waypoints"][0]
        # Primer tramo (alfa -> wp) o segundo (wp -> gamma) deben ser múltiplos exactos de 45°
        dx1, dy1 = abs(wx - st_alfa.x), abs(wy - st_alfa.y)
        dx2, dy2 = abs(st_gamma.x - wx), abs(st_gamma.y - wy)
        assert dx1 < 0.2 or dy1 < 0.2 or abs(dx1 - dy1) < 0.2
        assert dx2 < 0.2 or dy2 < 0.2 or abs(dx2 - dy2) < 0.2

        # 2. Poner pasillo en construcción y re-alinear en modo orthogonal (90°/180°)
        upd_resp = api_client.post(
            "/api/corridors/update/",
            data=json.dumps({
                "corridor_id": corr_id,
                "status": "construction",
                "snap": True,
                "snap_mode": "orthogonal",
            }),
            content_type="application/json",
        )
        assert upd_resp.status_code == 200
        upd_corr = upd_resp.json()["corridor"]
        assert upd_corr["status"] == "construction"
        assert upd_corr["waypoints"] == [[2100.0, 2000.0]]

        # Verificar que GET /api/network/ refleja el estado en construcción
        net_data = api_client.get("/api/network/").json()
        net_corr = next(c for c in net_data["transfer_corridors"] if c["id"] == corr_id)
        assert net_corr["status"] == "construction"

        # 3. align_all=True re-alinea todos los pasillos en modo octilinear
        align_resp = api_client.post(
            "/api/corridors/update/",
            data=json.dumps({"align_all": True, "snap_mode": "octilinear"}),
            content_type="application/json",
        )
        assert align_resp.status_code == 200
        assert align_resp.json()["updated_count"] >= 1
        aligned_corr = next(c for c in align_resp.json()["transfer_corridors"] if c["id"] == corr_id)
        assert aligned_corr["waypoints"] == [[2100.0, 1850.0]]

        # 4. Errores 404 y 400
        assert api_client.post(
            "/api/corridors/update/",
            data=json.dumps({"corridor_id": "corridor-inexistente", "snap": True}),
            content_type="application/json",
        ).status_code == 404

        assert api_client.post(
            "/api/corridors/update/",
            data=json.dumps({"corridor_id": corr_id, "status": "desconocido"}),
            content_type="application/json",
        ).status_code == 400

        # Limpiar
        api_client.post(
            "/api/corridors/delete/",
            data=json.dumps({"corridor_id": corr_id}),
            content_type="application/json",
        )


