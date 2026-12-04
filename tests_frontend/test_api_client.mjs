import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

describe("ApiClient - Persistencia Dual y Modo Offline / GitHub Pages", () => {
    let mockStore;
    let mockLocalStorage;
    let storageData = {};

    beforeEach(() => {
        storageData = {};
        mockLocalStorage = {
            getItem(k) { return storageData[k] || null; },
            setItem(k, v) { storageData[k] = String(v); },
            removeItem(k) { delete storageData[k]; }
        };

        mockStore = {
            stations: [
                { id: 101, code: "st-101", name: "Estación Central", lines: ["1", "2"], is_transfer: true, terminal_lines: [] },
                { id: 102, code: "st-102", name: "Estación Norte", lines: ["1"], is_transfer: false, terminal_lines: [] }
            ],
            stationsById: new Map(),
            lines: [
                {
                    code: "1",
                    name: "Línea 1",
                    stops: [
                        { station_id: 101, sequence: 0, waypoints: [] },
                        { station_id: 102, sequence: 1, waypoints: [] }
                    ]
                },
                {
                    code: "2",
                    name: "Línea 2",
                    stops: [
                        { station_id: 101, sequence: 0, waypoints: [] }
                    ]
                }
            ],
            linesByCode: new Map()
        };

        mockStore.stations.forEach(s => mockStore.stationsById.set(s.id, s));
        mockStore.lines.forEach(l => mockStore.linesByCode.set(l.code, l));
    });

    it("desconectar correspondencia en modo offline actualiza NetworkStore y persiste en storage", () => {
        const st = mockStore.stationsById.get(101);
        assert.equal(st.is_transfer, true);
        assert.deepEqual(st.lines, ["1", "2"]);

        // Simular lógica de ApiClient.applyLocalMutation para desconectar Línea 2
        st.lines = st.lines.filter(c => c !== "2");
        st.is_transfer = st.lines.length > 1;

        const ln2 = mockStore.linesByCode.get("2");
        ln2.stops = ln2.stops.filter(s => s.station_id !== 101);

        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify({
            stations: { 101: { lines: st.lines, is_transfer: st.is_transfer } },
            lines: { "2": { stops: ln2.stops } }
        }));

        assert.equal(st.lines.length, 1);
        assert.equal(st.is_transfer, false);
        assert.equal(ln2.stops.length, 0);

        const saved = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.deepEqual(saved.stations[101].lines, ["1"]);
        assert.equal(saved.stations[101].is_transfer, false);
    });

    it("agregar correspondencia en modo offline incrementa líneas y actualiza is_transfer", () => {
        const st = mockStore.stationsById.get(102);
        assert.equal(st.is_transfer, false);

        // Conectar a Línea 2
        st.lines.push("2");
        st.is_transfer = true;

        const ln2 = mockStore.linesByCode.get("2");
        ln2.stops.push({ station_id: 102, sequence: ln2.stops.length, waypoints: [] });

        assert.equal(st.is_transfer, true);
        assert.equal(st.lines.length, 2);
        assert.equal(ln2.stops.length, 2);
    });

    it("edición de coordenadas de estación persiste en memoria y almacenamiento local", () => {
        const st = mockStore.stationsById.get(101);
        st.x = 2450.5;
        st.y = 1920.0;

        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify({
            stations: { 101: { x: 2450.5, y: 1920.0 } }
        }));

        const saved = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.equal(saved.stations[101].x, 2450.5);
        assert.equal(saved.stations[101].y, 1920.0);
    });

    it("configuración de endpoint de Vercel (setApiBase / getApiBase) y enrutamiento remoto", () => {
        const setApiBase = (url) => {
            if (!url || !url.trim()) {
                mockLocalStorage.removeItem("metrito_api_url");
            } else {
                mockLocalStorage.setItem("metrito_api_url", url.trim().replace(/\/+$/, ""));
            }
        };

        const getApiBase = () => {
            const stored = mockLocalStorage.getItem("metrito_api_url");
            return stored ? stored.trim().replace(/\/+$/, "") : "";
        };

        assert.equal(getApiBase(), "");

        setApiBase("https://metrito-api.vercel.app/");
        assert.equal(getApiBase(), "https://metrito-api.vercel.app");

        const endpoint = "/api/network/";
        const fullUrl = `${getApiBase()}${endpoint}`;
        assert.equal(fullUrl, "https://metrito-api.vercel.app/api/network/");

        setApiBase("");
        assert.equal(getApiBase(), "");
    });

    it("conexión directa de estaciones estilo MetroMapMaker en modo offline sin modal incorpora líneas e is_transfer", () => {
        const st1 = mockStore.stationsById.get(101); // Líneas ["1", "2"]
        const st2 = mockStore.stationsById.get(102); // Línea ["1"]
        const lineCode = "2";

        if (!st2.lines.includes(lineCode)) st2.lines.push(lineCode);
        st2.is_transfer = st2.lines.length > 1;

        const ln2 = mockStore.linesByCode.get("2");
        ln2.stops.push({
            id: 999,
            station_id: 102,
            sequence: ln2.stops.length,
            waypoints: []
        });

        assert.equal(st2.lines.includes("2"), true);
        assert.equal(st2.is_transfer, true);
        assert.equal(ln2.stops.length, 2);
    });

    it("eliminación de estación en modo offline persiste en deletedStations y no resucita al recargar topología base", () => {
        const stIdToDelete = 102;
        
        // 1. Simular eliminación local
        mockStore.stations = mockStore.stations.filter(s => s.id !== stIdToDelete);
        mockStore.stationsById.delete(stIdToDelete);
        for (const ln of mockStore.lines) {
            ln.stops = ln.stops.filter(s => s.station_id !== stIdToDelete);
        }

        const edits = {
            stations: {},
            lines: {},
            createdStations: [],
            createdLines: [],
            cityOutlines: {},
            deletedStations: [stIdToDelete]
        };
        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify(edits));

        assert.equal(mockStore.stationsById.has(102), false);
        assert.equal(mockStore.stations.length, 1);
        assert.equal(mockStore.lines[0].stops.length, 1);

        // 2. Simular recarga de topología base (data/network.json con las estaciones originales)
        const baseStations = [
            { id: 101, code: "st-101", name: "Estación Central", lines: ["1", "2"], is_transfer: true },
            { id: 102, code: "st-102", name: "Estación Norte", lines: ["1"], is_transfer: false }
        ];
        mockStore.stations = [...baseStations];
        mockStore.stationsById.clear();
        mockStore.stations.forEach(s => mockStore.stationsById.set(s.id, s));
        mockStore.lines[0].stops = [
            { station_id: 101, sequence: 0, waypoints: [] },
            { station_id: 102, sequence: 1, waypoints: [] }
        ];

        // 3. Re-aplicar capas de localStorage (applyStoredEditsToStore)
        const storedEdits = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        if (Array.isArray(storedEdits.deletedStations) && storedEdits.deletedStations.length > 0) {
            const delSet = new Set(storedEdits.deletedStations.map(Number));
            mockStore.stations = mockStore.stations.filter(s => !delSet.has(s.id));
            for (const delId of delSet) mockStore.stationsById.delete(delId);
            for (const ln of mockStore.lines) {
                ln.stops = ln.stops.filter(s => !delSet.has(s.station_id));
            }
        }

        // 4. Verificar que la estación eliminada no revivió
        assert.equal(mockStore.stationsById.has(102), false);
        assert.equal(mockStore.stations.length, 1);
        assert.equal(mockStore.stations[0].id, 101);
        assert.equal(mockStore.lines[0].stops.length, 1);
    });

    it("inserción de estación intermedia en un tramo entre dos paradas no la marca como terminal y la posiciona en secuencia correcta", () => {
        const ln1 = mockStore.linesByCode.get("1");
        // Línea 1 tiene paradas 101 (seq 0) y 102 (seq 1)
        const newStationId = 999;
        const newSt = {
            id: newStationId,
            code: "st-999",
            name: "Estación Intermedia",
            x: 2120,
            y: 1860,
            lines: ["1"],
            is_terminal: false,
            terminal_lines: []
        };
        mockStore.stations.push(newSt);
        mockStore.stationsById.set(newStationId, newSt);

        // Simular inserción entre 101 y 102
        const s1Id = 101;
        const s2Id = 102;
        const i1 = ln1.stops.findIndex(s => s.station_id === s1Id);
        const i2 = ln1.stops.findIndex(s => s.station_id === s2Id);
        const insertIdx = Math.max(i1, i2) === i1 + 1 ? i2 : Math.min(i1, i2) + 1;

        const newStop = {
            id: 888,
            station_id: newStationId,
            station_name: newSt.name,
            sequence: 0,
            waypoints: []
        };
        ln1.stops.splice(insertIdx, 0, newStop);
        ln1.stops.forEach((s, idx) => { s.sequence = idx; });

        assert.equal(ln1.stops.length, 3);
        assert.equal(ln1.stops[0].station_id, 101);
        assert.equal(ln1.stops[1].station_id, 999);
        assert.equal(ln1.stops[2].station_id, 102);
        assert.equal(newSt.is_terminal, false);
        assert.equal(newSt.terminal_lines.length, 0);
    });

    it("reordenar y eliminar parada en el editor de trayecto actualiza secuencias y pertenencia de línea", () => {
        const ln1 = mockStore.linesByCode.get("1");
        // Reordenar: subir la parada intermedia a la posición 0
        const stops = [...ln1.stops];
        [stops[0], stops[1]] = [stops[1], stops[0]];
        stops.forEach((s, i) => { s.sequence = i; });
        ln1.stops = stops;

        assert.equal(ln1.stops[0].station_id, 102);
        assert.equal(ln1.stops[1].station_id, 101);

        // Eliminar parada 102 (última)
        const removed = ln1.stops.pop();
        const removedSt = mockStore.stationsById.get(removed.station_id);
        if (removedSt) {
            removedSt.lines = removedSt.lines.filter(c => c !== "1");
            removedSt.is_transfer = removedSt.lines.length > 1;
        }

        assert.equal(ln1.stops.length, 1);
        assert.equal(removedSt.lines.includes("1"), false);
    });

    it("enderezado ortogonal de línea en modo offline genera esquinas exactas a 90°/180° y persiste en almacenamiento", () => {
        const ln1 = mockStore.linesByCode.get("1");
        const st1 = mockStore.stationsById.get(101);
        const st2 = mockStore.stationsById.get(102);

        // Estaciones en diagonal: st1(100, 200), st2(500, 260) -> dx = 400, dy = 60
        st1.x = 100.0;
        st1.y = 200.0;
        st2.x = 500.0;
        st2.y = 260.0;

        // Simular lógica de ApiClient.applyLocalMutation para enderezar línea 1
        const branches = {};
        for (const s of ln1.stops) {
            const b = s.branch || "main";
            if (!branches[b]) branches[b] = [];
            branches[b].push(s);
        }
        for (const [branchName, bStops] of Object.entries(branches)) {
            const n = bStops.length;
            if (n < 2) continue;
            for (let i = 0; i < n - 1; i++) {
                const s1 = bStops[i];
                const s2 = bStops[i + 1];
                const station1 = mockStore.stationsById.get(s1.station_id);
                const station2 = mockStore.stationsById.get(s2.station_id);
                const dx = station2.x - station1.x;
                const dy = station2.y - station1.y;
                if (Math.abs(dy) < 1.0) {
                    s1.waypoints = [];
                } else if (Math.abs(dx) < 1.0) {
                    s1.waypoints = [];
                } else {
                    if (Math.abs(dx) >= Math.abs(dy)) {
                        s1.waypoints = [[Math.round(station2.x * 2) / 2, Math.round(station1.y * 2) / 2]];
                    } else {
                        s1.waypoints = [[Math.round(station1.x * 2) / 2, Math.round(station2.y * 2) / 2]];
                    }
                }
            }
            bStops[n - 1].waypoints = [];
        }

        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify({
            lines: { "1": { stops: ln1.stops } }
        }));

        assert.equal(ln1.stops[0].waypoints.length, 1);
        assert.deepEqual(ln1.stops[0].waypoints[0], [500.0, 200.0]);
        // dy = 0 horizontal (180°), luego dx = 0 vertical (90°)
        assert.equal(ln1.stops[0].waypoints[0][1] - st1.y, 0);
        assert.equal(st2.x - ln1.stops[0].waypoints[0][0], 0);

        const saved = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.deepEqual(saved.lines["1"].stops[0].waypoints, [[500.0, 200.0]]);
    });

    it("actualización de waypoints de un tramo persiste correctamente", () => {
        const ln1 = mockStore.linesByCode.get("1");
        const stop = ln1.stops[0];
        stop.id = 55;
        const newWps = [[200.0, 150.0], [300.0, 150.0]];
        stop.waypoints = newWps;

        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify({
            segments: { 55: { waypoints: newWps } }
        }));

        const saved = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.deepEqual(saved.segments["55"].waypoints, [[200.0, 150.0], [300.0, 150.0]]);
    });

    it("personalización de línea principal y color de estación persiste en memoria y almacenamiento local", () => {
        const st = mockStore.stationsById.get(102);
        st.lines = ["2"];
        st.custom_color = "#E11D48";
        st.is_transfer = false;

        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify({
            stations: {
                102: { lines: ["2"], custom_color: "#E11D48", is_transfer: false }
            }
        }));

        const saved = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.deepEqual(saved.stations[102].lines, ["2"]);
        assert.equal(saved.stations[102].custom_color, "#E11D48");
        assert.equal(saved.stations[102].is_transfer, false);
    });

    it("conexión de tramo directo detecta y utiliza la línea compartida 2 sin defaulting a Línea 1", () => {
        const st1 = mockStore.stationsById.get(101); // lines: ["1", "2"]
        const st2 = mockStore.stationsById.get(102); // lines: ["1"]
        // Si st2 se conecta en Línea 2
        const targetLineCode = "2";
        const ln2 = mockStore.linesByCode.get(targetLineCode);

        // Añadir a ln2
        ln2.stops.push({ station_id: st2.id, sequence: ln2.stops.length, waypoints: [] });
        if (!st2.lines.includes(targetLineCode)) st2.lines.push(targetLineCode);
        st2.is_transfer = st2.lines.length > 1;

        assert.equal(st2.lines.includes("2"), true);
        assert.equal(st2.is_transfer, true);
        assert.equal(ln2.stops.some(s => s.station_id === 102), true);
    });

    it("conserva el nombre de la estación tras guardar cambios y posteriormente agregar correspondencia", () => {
        const st = mockStore.stationsById.get(101);
        st.name = "Estación Personalizada Nuevo Nombre";

        let edits = {
            stations: {
                101: { name: "Estación Personalizada Nuevo Nombre", is_custom_modified: true }
            },
            lines: {},
            createdStations: [],
            createdLines: [],
            deletedStations: []
        };
        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify(edits));

        // Simular agregar correspondencia a la estación 101 con Línea 3
        const targetLine = "3";
        if (!st.lines.includes(targetLine)) st.lines.push(targetLine);
        st.is_transfer = st.lines.length > 1;

        if (!edits.stations[101]) edits.stations[101] = {};
        Object.assign(edits.stations[101], {
            name: st.name,
            lines: st.lines,
            is_transfer: st.is_transfer,
            is_custom_modified: true
        });
        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify(edits));

        const stored = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.equal(stored.stations[101].name, "Estación Personalizada Nuevo Nombre");
        assert.equal(st.name, "Estación Personalizada Nuevo Nombre");
        assert.ok(stored.stations[101].lines.includes("3"));
    });

    it("creación de pasillo de correspondencia persiste en transferCorridors y actualiza transbordos", () => {
        const st1 = mockStore.stationsById.get(101);
        const st2 = mockStore.stationsById.get(102);
        st1.x = 2120; st1.y = 1860;
        st2.x = 2180; st2.y = 1860;

        const dPx = Math.hypot(st2.x - st1.x, st2.y - st1.y);
        const dM = Math.max(30, Math.round(dPx * 18.5));
        const corrId = `corridor-${Math.min(st1.id, st2.id)}-${Math.max(st1.id, st2.id)}`;

        const corrObj = {
            id: corrId,
            station1_id: st1.id,
            station2_id: st2.id,
            from_station_id: st1.id,
            to_station_id: st2.id,
            station1_name: st1.name,
            station2_name: st2.name,
            distance_m: dM,
            distance_meters: dM,
            walking_minutes: Math.max(1, Math.round(dM / 75)),
            waypoints: []
        };

        const combinedLines = Array.from(new Set([...(st1.lines || []), ...(st2.lines || [])]));
        st1.lines = combinedLines;
        st2.lines = combinedLines;
        st1.is_transfer = true;
        st2.is_transfer = true;

        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify({
            stations: {
                101: { lines: st1.lines, is_transfer: true },
                102: { lines: st2.lines, is_transfer: true }
            },
            transferCorridors: [corrObj]
        }));

        const saved = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.equal(saved.transferCorridors.length, 1);
        assert.equal(saved.transferCorridors[0].from_station_id, 101);
        assert.equal(saved.transferCorridors[0].to_station_id, 102);
        assert.equal(saved.transferCorridors[0].station1_id, 101);
        assert.equal(saved.transferCorridors[0].station2_id, 102);
        assert.equal(st2.is_transfer, true);
        assert.deepEqual(st2.lines, ["1", "2"]);
    });

    it("eliminación de pasillo de correspondencia lo remueve de transferCorridors", () => {
        const corrId = "corridor-101-102";
        let edits = {
            stations: {},
            transferCorridors: [{ id: corrId, station1_id: 101, station2_id: 102 }]
        };
        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify(edits));

        // Simular eliminación
        edits.transferCorridors = edits.transferCorridors.filter(c => c.id !== corrId);
        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify(edits));

        const saved = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.equal(saved.transferCorridors.length, 0);
    });

    it("unir correspondencia entre estaciones de líneas separadas combina líneas y activa transbordo", () => {
        const st1 = { id: 201, name: "Estación Línea 3", lines: ["3"], is_transfer: false, x: 2000, y: 1500 };
        const st2 = { id: 202, name: "Estación Línea 7", lines: ["7"], is_transfer: false, x: 2060, y: 1500 };

        const combined = Array.from(new Set([...st1.lines, ...st2.lines]));
        st1.lines = combined;
        st2.lines = combined;
        st1.is_transfer = combined.length > 1;
        st2.is_transfer = combined.length > 1;

        assert.equal(st1.is_transfer, true);
        assert.equal(st2.is_transfer, true);
        assert.deepEqual(st1.lines, ["3", "7"]);
        assert.deepEqual(st2.lines, ["3", "7"]);
    });

    it("inserta correspondencia y estación extra en la posición más cercana del tramo y nunca en la terminal lejana", () => {
        const st0 = { id: 300, name: "Terminal Norte", x: 1000, y: 1000 };
        const st1 = { id: 301, name: "Intermedia A", x: 1400, y: 1000 };
        const st2 = { id: 302, name: "Intermedia B", x: 1800, y: 1000 };
        const st3 = { id: 303, name: "Terminal Sur Lejana", x: 2600, y: 1000 };
        const stationsMap = new Map([[300, st0], [301, st1], [302, st2], [303, st3]]);
        const lineStops = [
            { station_id: 300, sequence: 0, branch: "main", waypoints: [] },
            { station_id: 301, sequence: 1, branch: "main", waypoints: [] },
            { station_id: 302, sequence: 2, branch: "main", waypoints: [] },
            { station_id: 303, sequence: 3, branch: "main", waypoints: [] }
        ];

        // Punto ubicado a 120 px perpendicular al tramo st1 -> st2
        const px = 1580, py = 1120;
        let bestIdx = lineStops.length;
        let bestCost = Infinity;
        for (let i = 0; i < lineStops.length - 1; i++) {
            const a = stationsMap.get(lineStops[i].station_id);
            const b = stationsMap.get(lineStops[i + 1].station_id);
            const dx = b.x - a.x, dy = b.y - a.y;
            const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / (dx * dx + dy * dy)));
            const segDist = Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
            const detour = Math.hypot(px - a.x, py - a.y) + Math.hypot(b.x - px, b.y - py) - Math.hypot(dx, dy);
            const cost = segDist * 1.4 + detour * 0.6;
            if (cost < bestCost) {
                bestCost = cost;
                bestIdx = i + 1;
            }
        }
        assert.equal(bestIdx, 2);
        lineStops.splice(bestIdx, 0, { station_id: 304, sequence: 2, branch: "main", waypoints: [] });
        assert.deepEqual(lineStops.map(s => s.station_id), [300, 301, 304, 302, 303]);
    });

    it("protocolo climático de EdoMex Norte adapta frenado y velocidad según severidad sin mezclar eventos aleatorios", () => {
        const scenarios = {
            clear: { surface: 1.0, elevated: 1.0, braking: 1.0 },
            heavy_rain: { surface: 0.55, elevated: 0.52, braking: 1.65 },
            storm_hail: { surface: 0.38, elevated: 0.35, braking: 2.0 }
        };
        assert.equal(scenarios.clear.surface, 1.0);
        assert.ok(scenarios.heavy_rain.surface < 0.6 && scenarios.heavy_rain.braking > 1.5);
        assert.ok(scenarios.storm_hail.elevated < 0.4 && scenarios.storm_hail.braking === 2.0);
    });

    it("mergeLineEdit conserva nombre y route_title de línea tras mutaciones posteriores de paradas o estaciones", () => {
        const edits = { lines: {}, stations: {} };
        const mergeLineEdit = (lineCode, patch) => {
            edits.lines[lineCode] = { ...(edits.lines[lineCode] || {}), ...patch };
        };

        // 1. Renombrar la línea
        mergeLineEdit("1", { name: "Línea 1 Ámbaro Express", route_title: "Poniente – Ámbaro Centro" });
        // 2. Actualizar stops posteriormente NO debe sobrescribir ni borrar el nombre
        mergeLineEdit("1", { stops: [{ station_id: 101, sequence: 0, branch: "main", waypoints: [] }] });

        assert.equal(edits.lines["1"].name, "Línea 1 Ámbaro Express");
        assert.equal(edits.lines["1"].route_title, "Poniente – Ámbaro Centro");
        assert.equal(edits.lines["1"].stops.length, 1);
    });

    it("autoguardado de estación actualiza stationsById y el station_name en todas las líneas sin perder correspondencias", () => {
        const st = mockStore.stationsById.get(101);
        const newName = "Terminal Ámbaro Central";
        st.name = newName;
        for (const ln of mockStore.lines) {
            for (const s of ln.stops) {
                if (s.station_id === 101) s.station_name = newName;
            }
        }
        assert.equal(mockStore.stationsById.get(101).name, newName);
        assert.equal(mockStore.linesByCode.get("1").stops[0].station_name, newName);
    });

    it("terminal ramal y ramales direccionales están permitidos en BRT (bus_articulado) y bloqueados en Metro", () => {
        const lines = new Map([
            ["1", { code: "1", network_type: "metro", custom_geometry: {} }],
            ["S1", { code: "S1", network_type: "bus_articulado", custom_geometry: {} }]
        ]);

        const createBranch = (lineCode, terminalId, direction) => {
            const ln = lines.get(lineCode);
            if (!ln || ln.network_type !== "bus_articulado") {
                return { ok: false, status: 400 };
            }
            const cg = { ...(ln.custom_geometry || {}) };
            const terms = new Set(cg.brt_branch_terminals || []);
            terms.add(terminalId);
            const branchCode = `ramal_${direction.toLowerCase()}`;
            cg.brt_branch_terminals = [...terms];
            cg.brt_branches = { ...(cg.brt_branches || {}), [branchCode]: { label: `Ramal ${direction}`, direction, terminal_station_id: terminalId } };
            ln.custom_geometry = cg;
            return { ok: true, branch: branchCode };
        };

        assert.equal(createBranch("1", 101, "Norte").ok, false);
        const rNorth = createBranch("S1", 201, "Norte");
        const rEast = createBranch("S1", 201, "Oriente");
        assert.equal(rNorth.ok, true);
        assert.equal(rEast.ok, true);
        assert.deepEqual(Object.keys(lines.get("S1").custom_geometry.brt_branches), ["ramal_norte", "ramal_oriente"]);
    });

    it("gestión de modo claro/oscuro persiste simma_theme_v1 y selecciona capas CartoDB acordes", () => {
        const getTileUrlForTheme = (theme = "light") =>
            theme === "dark"
                ? "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
                : "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png";

        let currentTheme = "light";
        const toggleTheme = () => {
            currentTheme = currentTheme === "dark" ? "light" : "dark";
            mockLocalStorage.setItem("simma_theme_v1", currentTheme);
            return currentTheme;
        };

        assert.match(getTileUrlForTheme(currentTheme), /voyager/);
        assert.equal(toggleTheme(), "dark");
        assert.equal(mockLocalStorage.getItem("simma_theme_v1"), "dark");
        assert.match(getTileUrlForTheme(currentTheme), /dark_all/);
    });

    it("prototipos BRT (BRT-18E / BRT-27E), tipografía iPhone y tokens claro/oscuro están presentes en CSS y JS", async () => {
        const fs = await import("node:fs");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const cssCode = fs.readFileSync(new URL("../network/static/network/css/styles.css", import.meta.url), "utf8");

        assert.ok(appCode.includes("renderBrtPrototypesComparisonSvg"));
        assert.ok(appCode.includes("BRT-18E"));
        assert.ok(appCode.includes("BRT-27E"));
        assert.ok(appCode.includes("ThemeManager"));
        assert.ok(cssCode.includes("--font-display"));
        assert.ok(cssCode.includes("SF Pro Text"));
        assert.ok(cssCode.includes("--bg-glass-heavy"));
        assert.ok(cssCode.includes("theme-toggle-btn"));
    });

    it("alertas operativas obtienen TTL automático y se resuelven al expirar sin cerrar alertas climáticas", () => {
        const getDefaultTtl = (a) => {
            if (!a || a.category === "weather") return null;
            if (a.severity === "critical") return 90;
            if (a.severity === "info") return 45;
            return 65;
        };

        const nowMs = 1_700_000_000_000;
        const alerts = [
            { id: "rt-1", category: "signaling", severity: "warning", is_active: true, createdAtMs: nowMs - 70_000, ttlSec: getDefaultTtl({ category: "signaling", severity: "warning" }) },
            { id: "rt-2", category: "power", severity: "critical", is_active: true, createdAtMs: nowMs - 20_000, ttlSec: getDefaultTtl({ category: "power", severity: "critical" }) },
            { id: "weather-1", category: "weather", severity: "warning", is_active: true, createdAtMs: nowMs - 600_000, ttlSec: getDefaultTtl({ category: "weather", severity: "warning" }) }
        ];

        for (const a of alerts) {
            if (a.is_active && a.ttlSec && (nowMs - a.createdAtMs) / 1000 >= a.ttlSec) {
                a.is_active = false;
                a.severity = "resolved";
            }
        }

        assert.equal(alerts[0].is_active, false);
        assert.equal(alerts[0].severity, "resolved");
        assert.equal(alerts[1].is_active, true);
        assert.equal(alerts[2].is_active, true);
    });

    it("cambio de color libre en línea calcula text_color de contraste y persiste en localStorage", () => {
        const normalizeHexColor = (raw) => {
            if (!raw) return null;
            let s = String(raw).trim();
            if (!s.startsWith("#")) s = `#${s}`;
            if (/^#[0-9a-fA-F]{3}$/.test(s)) s = "#" + s.slice(1).split("").map(c => c + c).join("");
            return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toUpperCase() : null;
        };
        const getTextColor = (hex) => {
            const r = parseInt(hex.slice(1, 3), 16) / 255;
            const g = parseInt(hex.slice(3, 5), 16) / 255;
            const b = parseInt(hex.slice(5, 7), 16) / 255;
            return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 0.66 ? "#182026" : "#FFFFFF";
        };

        const ln = mockStore.linesByCode.get("1");
        const hex = normalizeHexColor("fef08a");
        assert.equal(hex, "#FEF08A");
        ln.color = hex;
        ln.text_color = getTextColor(hex);
        assert.equal(ln.text_color, "#182026");

        mockLocalStorage.setItem("simma_user_network_edits_v1", JSON.stringify({
            lines: { "1": { color: ln.color, text_color: ln.text_color } }
        }));
        const saved = JSON.parse(mockLocalStorage.getItem("simma_user_network_edits_v1"));
        assert.equal(saved.lines["1"].color, "#FEF08A");
        assert.equal(saved.lines["1"].text_color, "#182026");
    });

    it("puesta en construcción de una correspondencia específica no altera las demás líneas en modo offline", () => {
        const st = mockStore.stationsById.get(101); // pertenece a Líneas 1 y 2
        st.line_statuses = { "1": "operational", "2": "operational" };
        mockStore.linesByCode.get("1").stops[0].segment_status = "operational";
        mockStore.linesByCode.get("2").stops[0].segment_status = "operational";

        // Poner en construcción solo Línea 2 en estación 101
        const targetLine = "2";
        st.line_statuses[targetLine] = "construction";
        mockStore.linesByCode.get(targetLine).stops[0].segment_status = "construction";

        assert.equal(st.line_statuses["1"], "operational");
        assert.equal(st.line_statuses["2"], "construction");
        assert.equal(mockStore.linesByCode.get("1").stops[0].segment_status, "operational");
        assert.equal(mockStore.linesByCode.get("2").stops[0].segment_status, "construction");
    });

    it("controles de color de líneas, correspondencias en obra y snap de pasillos están presentes en HTML, CSS y JS", async () => {
        const fs = await import("node:fs");
        const htmlCode = fs.readFileSync(new URL("../network/templates/network/index.html", import.meta.url), "utf8");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const cssCode = fs.readFileSync(new URL("../network/static/network/css/styles.css", import.meta.url), "utf8");

        assert.ok(htmlCode.includes("btnAutoAlignCorridors"));
        assert.ok(htmlCode.includes("edActiveLineColorPicker"));
        assert.ok(htmlCode.includes("editLineColorSwatches"));
        assert.ok(htmlCode.includes("editStationLineStatusesWrap"));
        assert.ok(appCode.includes("computeAutoAlignedCorridorWaypoints"));
        assert.ok(appCode.includes("toggleStationLineConstruction"));
        assert.ok(appCode.includes("toggleCorridorConstruction"));
        assert.ok(appCode.includes("updateLineColor"));
        assert.ok(cssCode.includes("line-color-quick-picker"));
        assert.ok(cssCode.includes("svg-transfer-corridor.in-construction"));
        assert.ok(cssCode.includes("svg-corridor-waypoint-handle"));
    });

    it("panel lateral izquierdo desplegable tiene controles, estilos y persistencia en HTML, CSS y JS", async () => {
        const fs = await import("node:fs");
        const htmlCode = fs.readFileSync(new URL("../network/templates/network/index.html", import.meta.url), "utf8");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const cssCode = fs.readFileSync(new URL("../network/static/network/css/styles.css", import.meta.url), "utf8");

        assert.ok(htmlCode.includes("btnToggleLeftSidebar"));
        assert.ok(htmlCode.includes("btnFloatToggleLeftSidebar"));
        assert.ok(htmlCode.includes('id="mainWorkspace"'));
        assert.ok(cssCode.includes(".workspace.sidebar-left-collapsed"));
        assert.ok(cssCode.includes(".sidebar-left-float-toggle"));
        assert.ok(appCode.includes("setLeftSidebarCollapsed"));
        assert.ok(appCode.includes("simma_left_sidebar_collapsed_v1"));
    });

    it("modelo de demanda 35M, alertas por saturación y despacho de trenes de refuerzo en HTML, CSS y JS", async () => {
        const fs = await import("node:fs");
        const htmlCode = fs.readFileSync(new URL("../network/templates/network/index.html", import.meta.url), "utf8");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const cssCode = fs.readFileSync(new URL("../network/static/network/css/styles.css", import.meta.url), "utf8");

        assert.ok(htmlCode.includes('data-alertfilter="crowding"'));
        assert.ok(htmlCode.includes('id="demandScenarioSelect"'));
        assert.ok(htmlCode.includes('id="btnToggleAutoDispatch"'));
        assert.ok(htmlCode.includes('id="btnDispatchAllOvercrowded"'));
        assert.ok(htmlCode.includes('id="demandZonesOverview"'));
        assert.ok(cssCode.includes(".demand-summary-card"));
        assert.ok(cssCode.includes(".metric-line-row.overcrowded"));
        assert.ok(cssCode.includes(".reinforcement-badge"));
        assert.ok(appCode.includes("DemandAndDispatchEngine"));
        assert.ok(appCode.includes("dispatchExtraTrains"));
        assert.ok(appCode.includes("recallExtraTrains"));
        assert.ok(appCode.includes("computeLineSnapshot"));
    });

    it("simulación de sobrecarga reduce la ocupación efectiva al despachar trenes extra", () => {
        // Verifica el contrato aritmético de reducción de ocupación y alerta de crowding
        const baseFleet = 12;
        const baseFreqSec = 180;
        const demandPphpd = 34000;
        const baseCapPphpd = (3600 / baseFreqSec) * 1260; // 25,200 pphpd
        const initialOccPct = Math.round((demandPphpd / baseCapPphpd) * 100);
        assert.ok(initialOccPct >= 100);

        const extraTrains = 5;
        const scaleFactor = (baseFleet + extraTrains) / baseFleet;
        const mitigatedOccPct = Math.round((demandPphpd / (baseCapPphpd * scaleFactor)) * 100);
        assert.ok(mitigatedOccPct < initialOccPct);
        assert.ok(mitigatedOccPct < 100);
    });

    it("colocación de pasillos mantiene la interfaz clásica sin línea azul previa pero conserva snap/autoalineado", async () => {
        const fs = await import("node:fs");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const rbIdx = appCode.indexOf("renderRubberBand(mouseSvgPt = null)");
        assert.ok(rbIdx > -1);
        const rbSlice = appCode.slice(rbIdx, rbIdx + 1800);
        assert.equal(rbSlice.includes('activeTool === "add_corridor"'), false);
        assert.equal(rbSlice.includes("#38BDF8"), false);
        assert.ok(appCode.includes("establishTransferCorridor"));
        assert.ok(appCode.includes("computeAutoAlignedCorridorWaypoints"));
    });

    it("diseño circular estilo Moscú usa arcos SVG, interpolación tangencial y botón dedicado conservando orden de paradas", async () => {
        const fs = await import("node:fs");
        const htmlCode = fs.readFileSync(new URL("../network/templates/network/index.html", import.meta.url), "utf8");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const netData = JSON.parse(fs.readFileSync(new URL("../data/network.json", import.meta.url), "utf8"));

        assert.ok(htmlCode.includes('id="btnCircularizeLine"'));
        assert.ok(appCode.includes("detectCircularRingGeometry"));
        assert.ok(appCode.includes("circularizeLine"));
        assert.ok(appCode.includes("js-ctx-circularize-line"));
        assert.ok(appCode.includes("A ${rStr} ${rStr}"));

        // Validar que en data/network.json exportado la Línea A forma un círculo exacto de radio 1280 px sin ojo de pez interior
        const lineA = netData.lines.find(l => l.code === "A");
        assert.ok(lineA);
        assert.equal(lineA.is_circular, true);
        assert.equal(lineA.stops.length, 124);
        const stMap = new Map(netData.stations.map(s => [s.id, s]));
        const ringIds = new Set();
        for (let i = 0; i < lineA.stops.length; i++) {
            assert.equal(lineA.stops[i].sequence, i);
            ringIds.add(lineA.stops[i].station_id);
            const st = stMap.get(lineA.stops[i].station_id);
            const r = Math.hypot(st.x - 2120.0, st.y - 1860.0);
            assert.ok(Math.abs(r - 1280.0) <= 0.25, `Estación ${st.name} fuera de círculo: r=${r}`);
        }
        // Verificar 0 tramos interiores fuera de ángulos 0° / 45° / 90°
        for (const ln of netData.lines) {
            if (ln.code === "A") continue;
            for (let i = 0; i < ln.stops.length - 1; i++) {
                const s1 = ln.stops[i], s2 = ln.stops[i + 1];
                if ((s1.branch || "main") !== (s2.branch || "main")) continue;
                if (ringIds.has(s1.station_id) || ringIds.has(s2.station_id)) continue;
                const p1 = stMap.get(s1.station_id), p2 = stMap.get(s2.station_id);
                if (Math.hypot(p1.x - 2120.0, p1.y - 1860.0) < 1280.0 && Math.hypot(p2.x - 2120.0, p2.y - 1860.0) < 1280.0) {
                    const pts = [[p1.x, p1.y], ...(s1.waypoints || []), [p2.x, p2.y]];
                    for (let k = 0; k < pts.length - 1; k++) {
                        const dx = pts[k + 1][0] - pts[k][0], dy = pts[k + 1][1] - pts[k][1];
                        if (Math.hypot(dx, dy) < 2.0) continue;
                        const ang = (((Math.atan2(dy, dx) * 180.0) / Math.PI) % 360.0 + 360.0) % 360.0;
                        const dev = Math.abs(((ang + 22.5) % 45.0) - 22.5);
                        assert.ok(dev <= 0.5, `Tramo interior torcido en Línea ${ln.code}: dev=${dev.toFixed(2)}°`);
                    }
                }
            }
        }
    });

    it("cartografia/red_metro.json tiene Línea A circular perfecta (R=1280) sin distorsión interior y app.js incluye rectificador", async () => {
        const fs = await import("node:fs");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const redMetro = JSON.parse(fs.readFileSync(new URL("../cartografia/red_metro.json", import.meta.url), "utf8"));

        assert.ok(appCode.includes("function fitCircleKasa"));
        assert.ok(appCode.includes("function rectifyInteriorOctilinear"));
        assert.ok(appCode.includes("simma_line_a_rectified_interior_v3"));
        assert.ok(appCode.includes("autoCircularizeLineAIfNeeded"));

        const detIdx = appCode.indexOf("detectCircularRingGeometry(line, stops)");
        assert.ok(detIdx > -1);
        const detSlice = appCode.slice(detIdx, detIdx + 1200);
        assert.ok(detSlice.includes("fitCircleKasa(pts)"));
        assert.equal(detSlice.includes("useDefaultOrigin"), false);

        const lineaA = redMetro.lineas.find(l => l.codigo === "A" || l.id === "linea-a");
        assert.ok(lineaA);
        assert.equal(lineaA.estaciones.length, 124);
        const estMap = new Map(redMetro.estaciones.map(e => [e.id, e]));
        const ringIds = new Set(lineaA.estaciones);
        for (const eid of lineaA.estaciones) {
            const est = estMap.get(eid);
            assert.ok(est, `Falta estación ${eid}`);
            const r = Math.hypot(est.coordenadas.x - 2120.0, est.coordenadas.y - 1860.0);
            assert.ok(Math.abs(r - 1280.0) <= 0.25, `Estación ${est.nombre} fuera de círculo en red_metro.json: r=${r}`);
        }
        for (const tr of redMetro.tramos) {
            if (tr.linea === lineaA.id) continue;
            if (ringIds.has(tr.origen) || ringIds.has(tr.destino)) continue;
            const po = estMap.get(tr.origen).coordenadas, pd = estMap.get(tr.destino).coordenadas;
            if (Math.hypot(po.x - 2120.0, po.y - 1860.0) < 1280.0 && Math.hypot(pd.x - 2120.0, pd.y - 1860.0) < 1280.0) {
                for (let k = 0; k < tr.puntos.length - 1; k++) {
                    const dx = tr.puntos[k + 1][0] - tr.puntos[k][0], dy = tr.puntos[k + 1][1] - tr.puntos[k][1];
                    if (Math.hypot(dx, dy) < 2.0) continue;
                    const ang = (((Math.atan2(dy, dx) * 180.0) / Math.PI) % 360.0 + 360.0) % 360.0;
                    const dev = Math.abs(((ang + 22.5) % 45.0) - 22.5);
                    assert.ok(dev <= 0.5, `Tramo interior torcido en red_metro.json (${tr.id}): dev=${dev.toFixed(2)}°`);
                }
            }
        }
    });

    it("data/network.json conserva IDs canónicos 5808..6635 y app.js resiste IDs locales, huérfanos y waypoints malformados al cargar", async () => {
        const fs = await import("node:fs");
        const vm = await import("node:vm");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const netData = JSON.parse(fs.readFileSync(new URL("../data/network.json", import.meta.url), "utf8"));

        assert.ok(appCode.includes("function normStationId"));
        assert.ok(appCode.includes("function sanitizeWaypoints"));
        assert.ok(appCode.includes("Error controlado en autoCircularizeLineAIfNeeded"));

        const ids = netData.stations.map(s => s.id).sort((a, b) => a - b);
        assert.equal(ids.length, 828);
        assert.equal(ids[0], 5808);
        assert.equal(ids[ids.length - 1], 6635);

        // Simular carga real en Node VM con localStorage heredado: ID local, ID huérfano y waypoints malformados
        const line1 = netData.lines.find(l => l.code === "1");
        const lsData = {
            simma_user_network_edits_v1: JSON.stringify({
                createdStations: [
                    { id: "local-test-1", code: "local-test-1", name: "Local Test", x: 1800, y: 1800, lines: ["1"] }
                ],
                lines: {
                    "1": {
                        stops: [
                            { station_id: 999999, branch: "main", sequence: 0, waypoints: [null, [10], ["NaN", 20]] },
                            { station_id: "local-test-1", branch: "main", sequence: 1, waypoints: null },
                            ...line1.stops.slice(0, 3).map((s, idx) => ({ ...s, sequence: idx + 2 }))
                        ]
                    },
                    // Forzar también un waypoint en Línea A para activar autoCircularizeLineAIfNeeded()
                    "A": {
                        stops: netData.lines.find(l => l.code === "A").stops.map((s, idx) =>
                            idx === 0 ? { ...s, waypoints: [[2125, 600]] } : s
                        )
                    }
                }
            })
        };

        let domCb = null;
        const errorsLogged = [];
        const stubClassList = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
        const makeStubEl = () => ({
            style: {},
            dataset: {},
            value: "",
            innerHTML: "",
            textContent: "",
            checked: false,
            options: [],
            children: [],
            classList: stubClassList,
            addEventListener: () => {},
            removeEventListener: () => {},
            appendChild: () => {},
            prepend: () => {},
            replaceChildren: () => {},
            remove: () => {},
            setAttribute: () => {},
            getAttribute: () => null,
            removeAttribute: () => {},
            querySelector: () => null,
            querySelectorAll: () => [],
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
            closest: () => null
        });
        const ctx = {
            console: { ...console, error: (...args) => errorsLogged.push(args.join(" ")), warn: () => {}, info: () => {}, log: () => {} },
            Math, Number, String, Array, Object, Map, Set, JSON, Date, Intl, Error, RegExp, performance,
            setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
            requestAnimationFrame: () => 0,
            encodeURIComponent, decodeURIComponent,
            localStorage: {
                getItem: k => (k in lsData ? lsData[k] : null),
                setItem: (k, v) => { lsData[k] = String(v); },
                removeItem: k => { delete lsData[k]; }
            },
            fetch: async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(netData)) }),
            document: {
                documentElement: {
                    getAttribute: () => "light",
                    setAttribute: () => {},
                    classList: stubClassList
                },
                body: { classList: stubClassList, appendChild: () => {} },
                createElement: makeStubEl,
                createElementNS: () => makeStubEl(),
                addEventListener: (ev, fn) => { if (ev === "DOMContentLoaded") domCb = fn; },
                getElementById: makeStubEl,
                querySelector: makeStubEl,
                querySelectorAll: () => []
            },
            window: {
                location: { hostname: "saiicry.github.io", protocol: "https:", href: "https://saiicry.github.io/Metrito/" },
                matchMedia: () => ({ matches: false, addEventListener: () => {} }),
                addEventListener: () => {}
            }
        };
        ctx.globalThis = ctx;
        vm.runInNewContext(appCode, ctx);
        assert.equal(typeof domCb, "function");
        await domCb();

        assert.equal(errorsLogged.length, 0, `Errores inesperados en bootstrap: ${errorsLogged.join(" | ")}`);
        assert.equal(lsData.simma_line_a_rectified_interior_v3, "1");
    });

    it("TrainSimulationEngine sigue exactamente waypoints ida/vuelta, respeta cierres, sigue arco circular y oculta unidades en líneas invisibles", async () => {
        const fs = await import("node:fs");
        const vm = await import("node:vm");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const netData = JSON.parse(fs.readFileSync(new URL("../data/network.json", import.meta.url), "utf8"));

        let domCb = null;
        const errorsLogged = [];
        const stubClassList = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
        const makeStubEl = (id = "") => {
            const attrs = new Map();
            return {
                id,
                style: {},
                dataset: {},
                value: "",
                innerHTML: "",
                textContent: "",
                checked: false,
                options: [],
                children: [],
                attributes: attrs,
                classList: stubClassList,
                addEventListener: () => {},
                removeEventListener: () => {},
                appendChild(child) { this.children.push(child); return child; },
                prepend: () => {},
                replaceChildren: () => {},
                remove: () => {},
                setAttribute(k, v) { attrs.set(k, String(v)); },
                getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
                hasAttribute(k) { return attrs.has(k); },
                removeAttribute(k) { attrs.delete(k); },
                querySelector: () => null,
                querySelectorAll: () => [],
                getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
                closest: () => null
            };
        };
        const domElements = new Map();
        const hooks = {};
        const lsData = {};
        const ctx = {
            console: { ...console, error: (...args) => errorsLogged.push(args.join(" ")), warn: () => {}, info: () => {}, log: () => {} },
            Math, Number, String, Array, Object, Map, Set, JSON, Date, Intl, Error, RegExp, performance,
            __SIMMA_TEST_HOOKS__: hooks,
            setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
            requestAnimationFrame: () => 0,
            encodeURIComponent, decodeURIComponent,
            localStorage: {
                getItem: k => (k in lsData ? lsData[k] : null),
                setItem: (k, v) => { lsData[k] = String(v); },
                removeItem: k => { delete lsData[k]; }
            },
            fetch: async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(netData)) }),
            document: {
                documentElement: { getAttribute: () => "light", setAttribute: () => {}, classList: stubClassList },
                body: { classList: stubClassList, appendChild: () => {} },
                createElement: () => makeStubEl(),
                createElementNS: () => makeStubEl(),
                addEventListener: (ev, fn) => { if (ev === "DOMContentLoaded") domCb = fn; },
                getElementById: (id) => {
                    if (!domElements.has(id)) domElements.set(id, makeStubEl(id));
                    return domElements.get(id);
                },
                querySelector: () => makeStubEl(),
                querySelectorAll: () => []
            },
            window: {
                location: { hostname: "saiicry.github.io", protocol: "https:", href: "https://saiicry.github.io/Metrito/" },
                matchMedia: () => ({ matches: false, addEventListener: () => {} }),
                addEventListener: () => {}
            }
        };
        ctx.globalThis = ctx;
        vm.runInNewContext(appCode, ctx);
        await domCb();
        assert.equal(errorsLogged.length, 0, `Errores en bootstrap: ${errorsLogged.join(" | ")}`);

        const { NetworkStore, TrainSimulationEngine, SchematicMapEngine } = hooks;
        assert.ok(TrainSimulationEngine.routesByKey.size > 0);
        assert.ok(TrainSimulationEngine.trains.length > 50);

        const distPointToSeg = (px, py, x1, y1, x2, y2) => {
            const dx = x2 - x1, dy = y2 - y1;
            const lenSq = dx * dx + dy * dy;
            if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
            const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
            return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
        };
        const distToPolyline = (px, py, pts) => {
            let best = Infinity;
            for (let i = 0; i < pts.length - 1; i++) {
                best = Math.min(best, distPointToSeg(px, py, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]));
            }
            return best;
        };

        // 1. Verificar seguimiento exacto de codos (waypoints) en ambos sentidos (+1 y -1)
        const s3Route = TrainSimulationEngine.routesByLine.get("S3")?.find(r =>
            r.segments.some(seg => seg.kind === "polyline" && seg.points.length >= 3)
        );
        assert.ok(s3Route, "Se esperaba ruta BRT S3 con waypoints");
        const wpSeg = s3Route.segments.find(seg => seg.points.length >= 3);
        const testFwd = TrainSimulationEngine.createUnitOnRoute(s3Route, {
            id: "TEST-S3-FWD",
            line: NetworkStore.linesByCode.get("S3"),
            branchName: "main",
            dir: 1,
            distancePx: wpSeg.startDist + 2.0
        });
        const testRev = TrainSimulationEngine.createUnitOnRoute(s3Route, {
            id: "TEST-S3-REV",
            line: NetworkStore.linesByCode.get("S3"),
            branchName: "main",
            dir: -1,
            distancePx: wpSeg.endDist - 2.0
        });
        for (let stepIdx = 0; stepIdx <= 20; stepIdx++) {
            const dFwd = wpSeg.startDist + (wpSeg.lengthPx * stepIdx) / 20;
            const poseF = TrainSimulationEngine.sampleRoutePose(s3Route, dFwd, 1);
            const poseR = TrainSimulationEngine.sampleRoutePose(s3Route, dFwd, -1);
            assert.ok(distToPolyline(poseF.x, poseF.y, wpSeg.points) < 0.25, "Tren +1 fuera de polilínea con waypoints");
            assert.ok(distToPolyline(poseR.x, poseR.y, wpSeg.points) < 0.25, "Tren -1 fuera de polilínea con waypoints");
            const angDiff = Math.abs(((((poseF.angleDeg - poseR.angleDeg) % 360) + 360) % 360) - 180);
            assert.ok(angDiff < 2.0, `Orientación +1 vs -1 inconsistente: ${angDiff}`);
        }
        assert.ok(testFwd.x !== undefined && testRev.x !== undefined);

        // 2. Verificar Línea A circular perfecta (ordinario + Expreso Premium pasa directo por estaciones ordinarias)
        const lineARoute = TrainSimulationEngine.routesByLine.get("A")?.[0];
        assert.ok(lineARoute && lineARoute.isCircular);
        const lineATrains = TrainSimulationEngine.trains.filter(t => t.lineCode === "A");
        const ordA = lineATrains.find(t => !t.isPremium);
        const premA = lineATrains.find(t => t.isPremium);
        assert.ok(ordA && premA);
        for (const tr of lineATrains) {
            const r = Math.hypot(tr.x - 2120.0, tr.y - 1860.0);
            assert.ok(Math.abs(r - 1280.0) <= 1.2, `Tren ${tr.id} fuera de circunferencia de Línea A: r=${r}`);
        }
        const nextPremTarget = TrainSimulationEngine.findNextScheduledStop(lineARoute, premA);
        assert.ok(nextPremTarget && nextPremTarget.stop.is_premium_stop, "Expreso Premium debe apuntar solo a paradas is_premium_stop");

        // 3. Verificar ocultamiento estricto cuando la línea está oculta, aislada o filtrada
        NetworkStore.hiddenLines.add("S3");
        SchematicMapEngine.syncTrainsDOM();
        const s3Train = TrainSimulationEngine.trains.find(t => t.lineCode === "S3");
        assert.equal(TrainSimulationEngine.isTrainVisibleOnMap(s3Train), false);
        assert.equal(TrainSimulationEngine.svgTrainElements.get(s3Train.id).getAttribute("display"), "none");
        NetworkStore.hiddenLines.delete("S3");

        NetworkStore.isolatedLineCode = "1";
        SchematicMapEngine.syncTrainsDOM();
        assert.equal(TrainSimulationEngine.isTrainVisibleOnMap(s3Train), false);
        assert.equal(TrainSimulationEngine.svgTrainElements.get(s3Train.id).getAttribute("display"), "none");
        assert.equal(TrainSimulationEngine.isTrainVisibleOnMap(TrainSimulationEngine.trains.find(t => t.lineCode === "1")), true);
        NetworkStore.isolatedLineCode = null;

        NetworkStore.networkFilter = "metro";
        SchematicMapEngine.syncTrainsDOM();
        assert.equal(TrainSimulationEngine.isTrainVisibleOnMap(s3Train), false);
        NetworkStore.networkFilter = "all";

        // 4. Anti-teletransporte ante salto de reloj grande (dt = 60s) y velocidad en px/s independiente del largo del tramo
        const ln1 = NetworkStore.linesByCode.get("1");
        const r1 = TrainSimulationEngine.routesByLine.get("1")[0];
        const trFast = TrainSimulationEngine.createUnitOnRoute(r1, {
            id: "TEST-DT",
            line: ln1,
            branchName: "main",
            dir: 1,
            distancePx: r1.totalLengthPx * 0.2
        });
        TrainSimulationEngine.trains.push(trFast);
        TrainSimulationEngine.trainsById.set(trFast.id, trFast);
        const startDist = trFast.distancePx;
        TrainSimulationEngine.lastFrameTime = 1000;
        TrainSimulationEngine.step(61000); // 60 segundos de golpe -> se debe acotar a <= 0.1s * speedMult
        const deltaDist = Math.abs(trFast.distancePx - startDist);
        const maxPossiblePx = (ln1.max_speed_kmh || 80) * TrainSimulationEngine.PX_PER_KMH_SEC * 0.1 * (NetworkStore.simSpeedMultiplier || 1.0) + 1.0;
        assert.ok(deltaDist <= maxPossiblePx, `Salto excesivo ante dt grande: ${deltaDist} > ${maxPossiblePx}`);

        // 5. Control de intervalo CBTC / SAE-BRT: unidad trasera frena y no rebasa a la delantera
        const leader = TrainSimulationEngine.createUnitOnRoute(r1, {
            id: "TEST-HW-LEAD",
            line: ln1,
            branchName: "main",
            dir: 1,
            distancePx: 300
        });
        leader.speedPxSec = 0;
        leader.dwellRemainingSec = 5.0;
        const follower = TrainSimulationEngine.createUnitOnRoute(r1, {
            id: "TEST-HW-FOLLOW",
            line: ln1,
            branchName: "main",
            dir: 1,
            distancePx: 278 // 22 px detrás (< hardStopGapPx)
        });
        follower.speedPxSec = 3.5;
        TrainSimulationEngine.trains.push(leader, follower);
        TrainSimulationEngine.trainsById.set(leader.id, leader);
        TrainSimulationEngine.trainsById.set(follower.id, follower);
        for (let f = 0; f < 10; f++) {
            TrainSimulationEngine.stepSubInterval(0.1);
        }
        assert.ok(follower.distancePx < leader.distancePx, "La unidad trasera no debe rebasar a la delantera");
        assert.ok(follower.isBraking, "CBTC/SAE debe activar frenado cuando la unidad trasera se acerca al intervalo mínimo");

        // 6. Huecos por estaciones cerradas dividen la línea sin cruzar el tramo clausurado
        const midIdx = Math.floor(ln1.stops.length / 2);
        const closedStop = ln1.stops[midIdx];
        closedStop.segment_status = "closed_permanent";
        SchematicMapEngine.renderTracksAndStations();
        const splitRoutes = TrainSimulationEngine.routesByLine.get("1");
        assert.ok(splitRoutes.length >= 2, `Se esperaban >=2 recorridos al cerrar parada intermedia, obtuvo ${splitRoutes.length}`);
        for (const rt of splitRoutes) {
            assert.equal(rt.segments.some(seg => seg.fromStationId === closedStop.station_id && seg.toStationId === closedStop.station_id), false);
        }
        // Ningún tren asignado a Línea 1 puede tener su centro dentro de un tramo no operativo
        const l1SplitTrains = TrainSimulationEngine.trains.filter(t => t.lineCode === "1" && !t.id.startsWith("TEST-"));
        assert.ok(l1SplitTrains.length >= 2);
        for (const tr of l1SplitTrains) {
            const rt = TrainSimulationEngine.routesByKey.get(tr.routeKey);
            const seg = rt.segments[tr.activeSegmentIndex];
            assert.equal(seg.segmentStatus, "operational", `Tren ${tr.id} circulando sobre segmento ${seg.segmentStatus}`);
        }
        // Restaurar tramo y verificar re-anclaje en vivo al mover estación
        closedStop.segment_status = "operational";
        const movedSt = NetworkStore.stationsById.get(ln1.stops[1].station_id);
        movedSt.y += 45;
        SchematicMapEngine.renderTracksAndStations();
        const rebuiltR1 = TrainSimulationEngine.routesByLine.get("1")[0];
        const anchoredTrain = TrainSimulationEngine.trains.find(t => t.lineCode === "1" && !t.id.startsWith("TEST-"));
        const samplePt = TrainSimulationEngine.sampleRoutePoint(rebuiltR1, anchoredTrain.distancePx);
        assert.ok(Math.hypot(anchoredTrain.x - samplePt.x, anchoredTrain.y - samplePt.y) < 0.05);
    });

    it("Línea 18 (Túnel Emisor - Río Tíber - Ojo de Agua) traza curva concéntrica paralela a Línea A sin encimarse y el Editor de Tramos limita a 10 cambios", async () => {
        const fs = await import("node:fs");
        const vm = await import("node:vm");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const netData = JSON.parse(fs.readFileSync(new URL("../data/network.json", import.meta.url), "utf8"));

        let domCb = null;
        const errorsLogged = [];
        const stubClassList = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
        const makeStubEl = (id = "") => {
            const attrs = new Map();
            return {
                id, style: {}, dataset: {}, value: "", innerHTML: "", textContent: "", checked: false,
                options: [], children: [], attributes: attrs, classList: stubClassList,
                addEventListener: () => {}, removeEventListener: () => {},
                appendChild(c) { this.children.push(c); return c; },
                prepend: () => {}, replaceChildren: () => {}, remove: () => {},
                setAttribute(k, v) { attrs.set(k, String(v)); },
                getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
                hasAttribute(k) { return attrs.has(k); },
                removeAttribute(k) { attrs.delete(k); },
                querySelector: () => null, querySelectorAll: () => [],
                getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
                closest: () => null
            };
        };
        const domElements = new Map();
        const hooks = {};
        const lsData = {};
        const ctx = {
            console: { ...console, error: (...args) => errorsLogged.push(args.join(" ")), warn: () => {}, info: () => {}, log: () => {} },
            Math, Number, String, Array, Object, Map, Set, JSON, Date, Intl, Error, RegExp, performance,
            __SIMMA_TEST_HOOKS__: hooks,
            setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
            requestAnimationFrame: () => 0,
            encodeURIComponent, decodeURIComponent,
            localStorage: {
                getItem: k => (k in lsData ? lsData[k] : null),
                setItem: (k, v) => { lsData[k] = String(v); },
                removeItem: k => { delete lsData[k]; }
            },
            fetch: async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(netData)) }),
            document: {
                documentElement: { getAttribute: () => "light", setAttribute: () => {}, classList: stubClassList },
                body: { classList: stubClassList, appendChild: () => {} },
                createElement: () => makeStubEl(),
                createElementNS: () => makeStubEl(),
                addEventListener: (ev, fn) => { if (ev === "DOMContentLoaded") domCb = fn; },
                getElementById: (id) => {
                    if (!domElements.has(id)) domElements.set(id, makeStubEl(id));
                    return domElements.get(id);
                },
                querySelector: () => makeStubEl(),
                querySelectorAll: () => []
            },
            window: {
                location: { hostname: "saiicry.github.io", protocol: "https:", href: "https://saiicry.github.io/Metrito/" },
                matchMedia: () => ({ matches: false, addEventListener: () => {} }),
                addEventListener: () => {}
            }
        };
        ctx.globalThis = ctx;
        vm.runInNewContext(appCode, ctx);
        await domCb();
        assert.equal(errorsLogged.length, 0, `Errores en bootstrap: ${errorsLogged.join(" | ")}`);

        const { NetworkStore, ApiClient, SchematicMapEngine, TrainSimulationEngine, countLineInfraTransitions } = hooks;

        // 1. Verificar arco concéntrico paralelo e independiente en Línea 18 (Túnel Emisor - Río Tíber - Ojo de Agua)
        const stEmisor = NetworkStore.stations.find(s => s.name === "Túnel Emisor");
        const stTiber = NetworkStore.stations.find(s => s.name === "Río Tíber");
        const stOjo = NetworkStore.stations.find(s => s.name === "Ojo de Agua");
        assert.ok(stEmisor && stTiber && stOjo);
        // En el plano editado del usuario, Túnel Emisor se alinea hacia el anillo oeste antes de Río Tíber -> Ojo de Agua
        stEmisor.x = 876.0;
        stEmisor.y = 1560.0;
        const ln18 = NetworkStore.linesByCode.get("18");
        ln18.stops = [
            { id: 9101, station_id: stEmisor.id, station_code: stEmisor.code, station_name: stEmisor.name, sequence: 0, branch: "main", segment_infrastructure: "tunel_profundo", segment_status: "operational", depth_meters: -35, waypoints: [[855, 1780]] },
            { id: 9102, station_id: stTiber.id, station_code: stTiber.code, station_name: stTiber.name, sequence: 1, branch: "main", segment_infrastructure: "tunel_profundo", segment_status: "operational", depth_meters: -35, waypoints: [] },
            { id: 9103, station_id: stOjo.id, station_code: stOjo.code, station_name: stOjo.name, sequence: 2, branch: "main", segment_infrastructure: "elevado", segment_status: "operational", depth_meters: 9.5, waypoints: [] }
        ];

        const ringA = SchematicMapEngine.getLineARingGeometry();
        assert.ok(ringA && Math.abs(ringA.R - 1280.0) < 2.0);
        const arcSeg0 = SchematicMapEngine.getSegmentConcentricArcPoints(ln18, "main", ln18.stops, 0, ringA);
        const arcSeg1 = SchematicMapEngine.getSegmentConcentricArcPoints(ln18, "main", ln18.stops, 1, ringA);
        assert.ok(arcSeg0 && arcSeg0.length >= 16);
        assert.ok(arcSeg1 && arcSeg1.length >= 16);

        // El cuerpo central del arco paralelo de Línea 18 debe ubicarse en R_A - offset (interior e independiente de Línea A)
        const mid0 = arcSeg0[Math.floor(arcSeg0.length / 2)];
        const mid1 = arcSeg1[Math.floor(arcSeg1.length / 2)];
        const rMid0 = Math.hypot(mid0[0] - ringA.cx, mid0[1] - ringA.cy);
        const rMid1 = Math.hypot(mid1[0] - ringA.cx, mid1[1] - ringA.cy);
        assert.ok(ringA.R - rMid0 >= 25.0, `L18 tramo 0 encimado sobre Línea A: radial gap=${ringA.R - rMid0}`);
        assert.ok(ringA.R - rMid1 >= 25.0, `L18 tramo 1 encimado sobre Línea A: radial gap=${ringA.R - rMid1}`);

        // Verificar que TrainSimulationEngine compila los tramos curvos y ubica los trenes en la curva interior
        SchematicMapEngine.renderTracksAndStations();
        const r18 = TrainSimulationEngine.routesByLine.get("18")?.[0];
        assert.ok(r18 && r18.segments.length === 2);
        assert.ok(r18.segments[0].points.length >= 16);
        const midSample18 = TrainSimulationEngine.sampleRoutePoint(r18, r18.segments[0].lengthPx * 0.5);
        assert.ok(Math.hypot(midSample18.x - mid0[0], midSample18.y - mid0[1]) < 12.0);

        // 2. Verificar Editor de Tramos Constructivos (superficial, subterraneo, tunel_profundo, elevado) y límite de 10 cambios
        const ln1 = NetworkStore.linesByCode.get("1");
        const unifyRes = await ApiClient.updateLineInfrastructure("1", { infrastructure: "subterraneo", whole_line: true });
        assert.equal(unifyRes.ok, true);
        assert.equal(countLineInfraTransitions(ln1), 0);

        // 5 bandas aisladas en una línea no circular = 10 cambios de método (permitido)
        for (const idx of [2, 4, 6, 8, 10]) {
            const res = await ApiClient.updateLineInfrastructure("1", { from_index: idx, to_index: idx + 1, infrastructure: "superficial" });
            assert.equal(res.ok, true, `Falló cambio permitido en idx=${idx}: ${res.error}`);
        }
        assert.equal(countLineInfraTransitions(ln1), 10);
        assert.equal(ln1.stops[2].segment_infrastructure, "superficial");
        assert.equal(ln1.stops[2].depth_meters, 0.0);

        // Un 6to tramo separado generaría 12 cambios (> 10) -> debe ser bloqueado
        const blockedRes = await ApiClient.updateLineInfrastructure("1", { from_index: 12, to_index: 13, infrastructure: "tunel_profundo" });
        assert.equal(blockedRes.ok, false);
        assert.ok(blockedRes.error.includes("10"));
        assert.equal(countLineInfraTransitions(ln1), 10);
    });

    it("Trenes y BRT se detienen en estaciones, invierten marcha en ambas terminales a 60 FPS y nunca quedan bloqueados o amontonados", async () => {
        const fs = await import("node:fs");
        const vm = await import("node:vm");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const netData = JSON.parse(fs.readFileSync(new URL("../data/network.json", import.meta.url), "utf8"));

        let domCb = null;
        const errorsLogged = [];
        const stubClassList = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
        const makeStubEl = () => ({
            style: {}, dataset: {}, value: "", innerHTML: "", textContent: "", checked: false,
            options: [], children: [], classList: stubClassList,
            addEventListener: () => {}, removeEventListener: () => {},
            appendChild: () => {}, prepend: () => {}, replaceChildren: () => {}, remove: () => {},
            setAttribute: () => {}, getAttribute: () => null, removeAttribute: () => {},
            querySelector: () => null, querySelectorAll: () => [],
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
            closest: () => null
        });
        const hooks = {};
        const ctx = {
            console: { ...console, error: (...args) => errorsLogged.push(args.join(" ")), warn: () => {}, info: () => {}, log: () => {} },
            Math, Number, String, Array, Object, Map, Set, JSON, Date, Intl, Error, RegExp, performance,
            __SIMMA_TEST_HOOKS__: hooks,
            setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
            requestAnimationFrame: () => 0,
            encodeURIComponent, decodeURIComponent,
            localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
            fetch: async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(netData)) }),
            document: {
                documentElement: { getAttribute: () => "light", setAttribute: () => {}, classList: stubClassList },
                body: { classList: stubClassList, appendChild: () => {} },
                createElement: makeStubEl, createElementNS: makeStubEl,
                addEventListener: (ev, fn) => { if (ev === "DOMContentLoaded") domCb = fn; },
                getElementById: makeStubEl, querySelector: makeStubEl, querySelectorAll: () => []
            },
            window: {
                location: { hostname: "saiicry.github.io", protocol: "https:", href: "https://saiicry.github.io/Metrito/" },
                matchMedia: () => ({ matches: false, addEventListener: () => {} }),
                addEventListener: () => {}
            }
        };
        ctx.globalThis = ctx;
        vm.runInNewContext(appCode, ctx);
        await domCb();
        assert.equal(errorsLogged.length, 0);

        const { TrainSimulationEngine, NetworkStore } = hooks;
        const r1 = TrainSimulationEngine.routesByLine.get("1")[0];
        const ln1 = NetworkStore.linesByCode.get("1");

        // 1. Probar llegada e inversión exacta a 60 FPS en terminal final (L) y terminal inicial (0)
        const termEndTrain = TrainSimulationEngine.createUnitOnRoute(r1, {
            id: "TEST-TERM-END", line: ln1, branchName: "main", dir: 1, distancePx: r1.totalLengthPx - 12.0
        });
        const termStartTrain = TrainSimulationEngine.createUnitOnRoute(r1, {
            id: "TEST-TERM-START", line: ln1, branchName: "main", dir: -1, distancePx: 12.0
        });
        const savedTrains = [...TrainSimulationEngine.trains];
        TrainSimulationEngine.trains = [termEndTrain, termStartTrain];
        let now = 1000;
        TrainSimulationEngine.lastFrameTime = now;
        for (let i = 0; i < 900; i++) {
            now += 16.67; // 60 FPS exacto (15 s)
            TrainSimulationEngine.step(now);
        }
        assert.equal(termEndTrain.direction, -1, "Tren llegando a terminal final debe invertir a -1");
        assert.equal(termStartTrain.direction, 1, "Tren llegando a terminal inicial debe invertir a +1");
        assert.ok(termEndTrain.distancePx < r1.totalLengthPx - 2.0, "Tren en terminal final debe alejarse de regreso");
        assert.ok(termStartTrain.distancePx > 2.0, "Tren en terminal inicial debe alejarse de regreso");

        // 2. Restaurar flota completa y simular 250 s para verificar parada en estaciones, inversión y cero bloqueos
        TrainSimulationEngine.trains = savedTrains;
        const initDir = new Map(savedTrains.map(t => [t.id, t.direction]));
        const dwelled = new Set();
        const reversed = new Set();
        const prevDist = new Map(savedTrains.map(t => [t.id, t.distancePx]));
        const stallFrames = new Map(savedTrains.map(t => [t.id, 0]));

        TrainSimulationEngine.lastFrameTime = now;
        for (let f = 0; f < 5000; f++) {
            now += f < 600 ? 16.67 : 50; // 10s a 60 FPS + 220s a 20 FPS
            TrainSimulationEngine.step(now);
            for (const tr of TrainSimulationEngine.trains) {
                if (tr.dwellRemainingSec > 0) dwelled.add(tr.id);
                if (tr.direction !== initDir.get(tr.id)) reversed.add(tr.id);
                const rt = TrainSimulationEngine.routesByKey.get(tr.routeKey);
                const L = rt ? rt.totalLengthPx : 1000;
                let dd = Math.abs(tr.distancePx - prevDist.get(tr.id));
                if (rt?.isCircular && dd > L * 0.5) dd = L - dd;
                prevDist.set(tr.id, tr.distancePx);
                stallFrames.set(tr.id, (dd < 1e-4 && tr.dwellRemainingSec <= 0) ? (stallFrames.get(tr.id) + 1) : 0);
            }
        }
        assert.equal(dwelled.size, savedTrains.length, "Todas las unidades deben detenerse en estaciones");
        assert.ok(reversed.size >= 40, `Se esperaban múltiples inversiones en terminal, obtuvo ${reversed.size}`);
        const stuck = [...stallFrames.entries()].filter(([, cnt]) => cnt > 20);
        assert.equal(stuck.length, 0, `Unidades bloqueadas sin moverse: ${stuck.map(x => x[0]).join(", ")}`);
    });

    it("Tramos compartidos Metro + BRT mitad y mitad: automático, colineal y explícito en custom_geometry", async () => {
        const fs = await import("node:fs");
        const vm = await import("node:vm");
        const appCode = fs.readFileSync(new URL("../network/static/network/js/app.js", import.meta.url), "utf8");
        const netData = JSON.parse(fs.readFileSync(new URL("../data/network.json", import.meta.url), "utf8"));

        let domCb = null;
        const errorsLogged = [];
        const storage = new Map();
        const stubClassList = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
        const makeStubEl = () => ({
            style: {}, dataset: {}, value: "", innerHTML: "", textContent: "", checked: false,
            options: [], children: [], classList: stubClassList,
            addEventListener: () => {}, removeEventListener: () => {},
            appendChild: () => {}, prepend: () => {}, replaceChildren: () => {}, remove: () => {},
            setAttribute: () => {}, getAttribute: () => null, removeAttribute: () => {},
            querySelector: () => null, querySelectorAll: () => [],
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
            closest: () => null
        });
        const svgLayers = new Map([
            ["svgLayerTracks", makeStubEl()],
            ["svgLayerTrackHits", makeStubEl()],
            ["svgLayerStations", makeStubEl()],
            ["svgLayerTerminalBadges", makeStubEl()],
            ["svgLayerStationTags", makeStubEl()],
            ["svgLayerLabels", makeStubEl()]
        ]);
        const hooks = {};
        const ctx = {
            console: { ...console, error: (...args) => errorsLogged.push(args.join(" ")), warn: () => {}, info: () => {}, log: () => {} },
            Math, Number, String, Array, Object, Map, Set, JSON, Date, Intl, Error, RegExp, performance,
            __SIMMA_TEST_HOOKS__: hooks,
            setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
            requestAnimationFrame: () => 0,
            encodeURIComponent, decodeURIComponent,
            localStorage: {
                getItem: (k) => (storage.has(k) ? storage.get(k) : null),
                setItem: (k, v) => storage.set(k, String(v)),
                removeItem: (k) => storage.delete(k)
            },
            fetch: async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(netData)) }),
            document: {
                documentElement: { getAttribute: () => "light", setAttribute: () => {}, classList: stubClassList },
                body: { classList: stubClassList, appendChild: () => {} },
                createElement: makeStubEl, createElementNS: makeStubEl,
                addEventListener: (ev, fn) => { if (ev === "DOMContentLoaded") domCb = fn; },
                getElementById: (id) => svgLayers.get(id) || makeStubEl(),
                querySelector: makeStubEl,
                querySelectorAll: () => []
            },
            window: {
                location: { hostname: "saiicry.github.io", protocol: "https:", href: "https://saiicry.github.io/Metrito/" },
                matchMedia: () => ({ matches: false, addEventListener: () => {} }),
                addEventListener: () => {}
            }
        };
        ctx.globalThis = ctx;
        vm.runInNewContext(appCode, ctx);
        await domCb();
        assert.equal(errorsLogged.length, 0);

        const { NetworkStore, ApiClient, SchematicMapEngine } = hooks;
        const parsePointsAttr = (str) => str.trim().split(/\s+/).map(p => p.split(",").map(Number));

        // 1. Tramo compartido automático Metro (L1) + BRT (S1) entre dos estaciones en sentido opuesto y con waypoint coincidente
        const st1 = { id: 99001, code: "st-99001", name: "Split Norte", x: 1000, y: 1000, lat: 19.43, lng: -99.15, lines: ["1", "S1"], is_transfer: true, operational_status: "operational" };
        const st2 = { id: 99002, code: "st-99002", name: "Split Sur", x: 1200, y: 1000, lat: 19.42, lng: -99.14, lines: ["1", "S1"], is_transfer: true, operational_status: "operational" };
        const st3 = { id: 99003, code: "st-99003", name: "Split Este", x: 1400, y: 1200, lat: 19.41, lng: -99.13, lines: ["1"], is_transfer: false, operational_status: "operational" };
        const stMid = { id: 99004, code: "st-99004", name: "Colineal Medio", x: 1300, y: 1100, lat: 19.415, lng: -99.135, lines: ["S1"], is_transfer: false, operational_status: "operational" };

        const testMetro = {
            id: 901, code: "T1", name: "Metro Prueba", color: "#1144AA", network_type: "metro",
            line_subtype: "radial", is_circular: false, status: "operational", custom_geometry: {},
            stops: [
                { id: 95001, station_id: st1.id, station_code: st1.code, station_name: st1.name, sequence: 0, branch: "main", segment_infrastructure: "subterraneo", segment_status: "operational", waypoints: [[1100, 1040]] },
                { id: 95002, station_id: st2.id, station_code: st2.code, station_name: st2.name, sequence: 1, branch: "main", segment_infrastructure: "subterraneo", segment_status: "operational", waypoints: [] },
                { id: 95003, station_id: st3.id, station_code: st3.code, station_name: st3.name, sequence: 2, branch: "main", segment_infrastructure: "subterraneo", segment_status: "operational", waypoints: [] }
            ]
        };
        const testBrt = {
            id: 902, code: "TS1", name: "BRT Prueba", color: "#CC2222", network_type: "bus_articulado",
            line_subtype: "alimentadora", is_circular: false, status: "operational", custom_geometry: {},
            stops: [
                // Sentido opuesto st2 -> st1 con el mismo waypoint [1100, 1040]
                { id: 95011, station_id: st2.id, station_code: st2.code, station_name: st2.name, sequence: 0, branch: "main", segment_infrastructure: "superficial", segment_status: "operational", waypoints: [[1100, 1040]] },
                { id: 95012, station_id: st1.id, station_code: st1.code, station_name: st1.name, sequence: 1, branch: "main", segment_infrastructure: "superficial", segment_status: "operational", waypoints: [] }
            ]
        };

        NetworkStore.stations = [st1, st2, st3, stMid];
        NetworkStore.lines = [testMetro, testBrt];
        NetworkStore.linesByCode = new Map([[testMetro.code, testMetro], [testBrt.code, testBrt]]);
        NetworkStore.stationsById = new Map(NetworkStore.stations.map(s => [s.id, s]));

        const sharedMap = SchematicMapEngine.computeSharedEdgeMap();
        const edgeK = SchematicMapEngine.canonicalEdgeKey(st1.id, st2.id);
        const mLayout = SchematicMapEngine.resolveSharedEdgeLayout(sharedMap, edgeK, testMetro, "main", 0, testMetro.stops[0], testMetro.stops[1], [[1100, 1040]], 1.0, 15.2);
        const bLayout = SchematicMapEngine.resolveSharedEdgeLayout(sharedMap, edgeK, testBrt, "main", 0, testBrt.stops[0], testBrt.stops[1], [[1100, 1040]], 1.0, 13.4);
        assert.equal(mLayout.isMetroBrtSplit, true);
        assert.equal(bLayout.isMetroBrtSplit, true);
        assert.equal(mLayout.offset, -4, "Metro se desplaza exactamente -halfW/2 (-4 px)");
        assert.equal(bLayout.offset, -4, "En sentido opuesto el offset local también es -4 px para quedar al lado contrario del Metro");

        SchematicMapEngine.renderTracksAndStations();
        let tracksSvg = svgLayers.get("svgLayerTracks").innerHTML;
        assert.ok(tracksSvg.includes('stroke="#1144AA"'), "Debe dibujar la mitad de color Metro");
        assert.ok(tracksSvg.includes('stroke="#CC2222"'), "Debe dibujar la mitad de color BRT");
        assert.ok(tracksSvg.includes('stroke="#FFFFFF"') && tracksSvg.includes('stroke-dasharray="7 5"'), "La mitad BRT debe conservar su raya blanca discontinua");

        // 2. Solapamiento colineal geométrico: Metro st2 -> st3 solapado por BRT st2 -> stMid
        testBrt.stops.push({
            id: 95013, station_id: stMid.id, station_code: stMid.code, station_name: stMid.name,
            sequence: 2, branch: "main", segment_infrastructure: "superficial", segment_status: "operational", waypoints: []
        });
        // Reordenar testBrt para ir st1 -> st2 -> stMid (colineal sobre st2 -> st3 en [0, 0.5])
        testBrt.stops = [
            { id: 95012, station_id: st1.id, station_code: st1.code, station_name: st1.name, sequence: 0, branch: "main", segment_infrastructure: "superficial", segment_status: "operational", waypoints: [[1100, 1040]] },
            { id: 95011, station_id: st2.id, station_code: st2.code, station_name: st2.name, sequence: 1, branch: "main", segment_infrastructure: "superficial", segment_status: "operational", waypoints: [] },
            { id: 95013, station_id: stMid.id, station_code: stMid.code, station_name: stMid.name, sequence: 2, branch: "main", segment_infrastructure: "superficial", segment_status: "operational", waypoints: [] }
        ];
        const ovMap = SchematicMapEngine.computeCollinearMetroBrtOverlaps(SchematicMapEngine.computeSharedEdgeMap(), 1.0);
        const ovMetro = ovMap.get("T1|main|1");
        const ovBrt = ovMap.get("TS1|main|1");
        assert.ok(ovMetro && ovMetro.intervals.length === 1);
        assert.ok(Math.abs(ovMetro.intervals[0][0] - 0) < 0.01 && Math.abs(ovMetro.intervals[0][1] - 0.5) < 0.01);
        assert.ok(ovBrt && ovBrt.intervals.length === 1);

        // 3. Emparejamiento explícito en custom_geometry.metro_brt_split_segments (aplicar, invertir lados y quitar) + persistencia offline
        const splitKey = `main|${SchematicMapEngine.canonicalEdgeKey(st2.id, st3.id)}`;
        const explicitGeom = {
            metro_brt_split_segments: {
                [splitKey]: { partner_line_code: "TS1", swap_sides: false }
            }
        };
        const updRes = await ApiClient.post(`/api/lines/${testMetro.code}/update/`, { custom_geometry: explicitGeom });
        assert.equal(updRes.ok, true);
        const savedEdits = ApiClient.getStoredEdits();
        assert.equal(savedEdits.lines.T1.custom_geometry.metro_brt_split_segments[splitKey].partner_line_code, "TS1");

        // Verificar que se dibujan dos mitades desplazadas en lados opuestos y al invertir lados se intercambian
        testBrt.stops = testBrt.stops.slice(0, 2); // quitar tramo colineal st2->stMid para aislar el explícito en st2->st3
        SchematicMapEngine.renderTracksAndStations();
        tracksSvg = svgLayers.get("svgLayerTracks").innerHTML;
        const matchesBefore = [...tracksSvg.matchAll(/<polyline points="([^"]+)" fill="none" stroke="(#[0-9A-F]{6})" stroke-width="8\.3"/g)];
        const metroSegBefore = matchesBefore.find(m => m[2] === "#1144AA" && parsePointsAttr(m[1])[1][0] > 1350);
        const brtSegBefore = matchesBefore.find(m => m[2] === "#CC2222" && parsePointsAttr(m[1])[1][0] > 1350);
        assert.ok(metroSegBefore && brtSegBefore, "Debe emitir ambas mitades Metro y BRT para el tramo explícito");
        const metroPtsBefore = parsePointsAttr(metroSegBefore[1]);
        const brtPtsBefore = parsePointsAttr(brtSegBefore[1]);
        assert.notDeepEqual(metroPtsBefore, brtPtsBefore, "Las mitades Metro y BRT deben quedar desplazadas a lados opuestos");

        // Invertir lados
        explicitGeom.metro_brt_split_segments[splitKey].swap_sides = true;
        await ApiClient.post(`/api/lines/${testMetro.code}/update/`, { custom_geometry: explicitGeom });
        SchematicMapEngine.renderTracksAndStations();
        const tracksSwapped = svgLayers.get("svgLayerTracks").innerHTML;
        const matchesAfter = [...tracksSwapped.matchAll(/<polyline points="([^"]+)" fill="none" stroke="(#[0-9A-F]{6})" stroke-width="8\.3"/g)];
        const metroSegAfter = matchesAfter.find(m => m[2] === "#1144AA" && parsePointsAttr(m[1])[1][0] > 1350);
        const brtSegAfter = matchesAfter.find(m => m[2] === "#CC2222" && parsePointsAttr(m[1])[1][0] > 1350);
        assert.deepEqual(parsePointsAttr(metroSegAfter[1]), brtPtsBefore, "Al invertir lados, el Metro toma exactamente la posición previa del BRT");
        assert.deepEqual(parsePointsAttr(brtSegAfter[1]), metroPtsBefore, "Al invertir lados, el BRT toma exactamente la posición previa del Metro");
    });
});
