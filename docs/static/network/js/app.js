/**
 * SMyT · Sistema de Metro y Transporte — Arquitectura Frontend y Motor de Tiempo Real
 *
 * Estructura modular:
 * 1. NetworkStore: Estado centralizado de datos (estaciones, líneas, horarios, alertas)
 *    estrictamente desacoplado de la capa de visualización.
 * 2. TrainSimulationEngine: Simulación física cinemática a 60 fps de trenes de Metro y
 *    autobuses articulados, incluyendo inversión en terminales, circuito cerrado en Línea A
 *    (Ordinario 150 s en 124 estaciones + Premium 300 s en 20 estaciones clave) y respeto
 *    de tramos clausurados (Línea C: 21 operativas / 13 cerradas permanentemente).
 * 3. SchematicMapEngine: Renderizador vectorial SVG interactivo (13020 x 4700) con zoom/pan,
 *    simbología de ingeniería civil y edición cartográfica arrastrando nodos y trazos.
 * 4. GeoMapEngine: Vista geográfica alternativa sobre Leaflet con coordenadas (lat, lng).
 * 5. BlueprintRenderer: Generador de corte transversal arquitectónico/ingenieril en SVG.
 */

(function () {
    "use strict";

    // =========================================================================
    // 1. ESTADO DE DATOS DE LA RED (Separado de la lógica de visualización)
    // =========================================================================
    const NetworkStore = {
        lines: [],
        linesByCode: new Map(),
        stations: [],
        stationsById: new Map(),
        sortedStations: [],
        alerts: [],
        kpis: {},
        ridershipAnalytics: null,

        // Filtros y estado de interfaz
        viewMode: "schematic",       // 'schematic' | 'geo'
        colorMode: "line",           // 'line' | 'infra'
        networkFilter: "all",        // 'all' | 'metro' | 'bus_articulado'
        infraFilter: "all",          // 'all' | 'subterraneo' | 'tunel_profundo' | 'superficial' | 'elevado' | 'closed_permanent' | 'construction'
        isolatedLineCode: null,      // Código de línea aislada o null
        showLabels: true,
        editMode: false,
        trackWidthScale: 1.0,
        distanceScale: 1.0,
        hiddenLines: new Set(),
        transferCorridors: [],
        transferCorridorsById: new Map(),
        draftRouteStops: [],
        activeLineCode: "1",
        activeBranchCode: "main",
        selectedStationId: null,
        selectedTrainId: null,
        alertFilter: "all",
        simSpeedMultiplier: 1,
        operationalTimeSec: 6 * 3600 + 30 * 60, // Sincronizado en vivo con America/Mexico_City

        // =====================================================================
        // MOTOR DE RELOJ REAL DE MÉXICO (America/Mexico_City)
        // =====================================================================
        getMexicoNowParts() {
            const now = new Date();
            try {
                const fmt = new Intl.DateTimeFormat("es-MX", {
                    timeZone: "America/Mexico_City",
                    year: "numeric",
                    month: "2-digit",
                    day: "2-digit",
                    weekday: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                    hourCycle: "h23"
                });
                const parts = {};
                for (const p of fmt.formatToParts(now)) {
                    parts[p.type] = p.value;
                }
                const hh = parseInt(parts.hour || "0", 10);
                const mm = parseInt(parts.minute || "0", 10);
                const ss = parseInt(parts.second || "0", 10);
                const timeStr = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
                const monthNames = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
                const mIdx = Math.max(0, Math.min(11, parseInt(parts.month || "1", 10) - 1));
                const dateShort = `${(parts.weekday || "").replace(".", "")} ${parts.day || ""} ${monthNames[mIdx]}`.trim();
                return {
                    hour: hh,
                    minute: mm,
                    second: ss,
                    month: mIdx + 1,
                    totalSec: hh * 3600 + mm * 60 + ss,
                    timeStr,
                    dateShort,
                    isPeak: (hh >= 7 && hh <= 9) || (hh >= 17 && hh <= 20)
                };
            } catch (e) {
                const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
                const mx = new Date(utcMs - 6 * 3600000);
                const hh = mx.getHours(), mm = mx.getMinutes(), ss = mx.getSeconds();
                return {
                    hour: hh,
                    minute: mm,
                    second: ss,
                    month: mx.getMonth() + 1,
                    totalSec: hh * 3600 + mm * 60 + ss,
                    timeStr: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`,
                    dateShort: "MX CST",
                    isPeak: (hh >= 7 && hh <= 9) || (hh >= 17 && hh <= 20)
                };
            }
        },

        async fetchAll(customFetch = globalThis.fetch) {
            let resp;
            const apiBase = (typeof ApiClient !== "undefined" && typeof ApiClient.getApiBase === "function") ? ApiClient.getApiBase() : "";
            const isStaticDefault = (typeof window !== "undefined" && (window.location.hostname.includes("github.io") || window.location.protocol === "file:")) && !apiBase;

            if (!isStaticDefault) {
                try {
                    const url = apiBase ? `${apiBase}/api/network/` : "/api/network/";
                    resp = await customFetch(url);
                    if (!resp || !resp.ok) {
                        throw new Error("Fallback to static data");
                    }
                    if (typeof ApiClient !== "undefined" && typeof ApiClient.updateConnectionStatusBadge === "function") {
                        ApiClient.updateConnectionStatusBadge(true);
                    }
                } catch (err) {
                    resp = await customFetch("data/network.json");
                    if (typeof ApiClient !== "undefined" && typeof ApiClient.updateConnectionStatusBadge === "function") {
                        ApiClient.updateConnectionStatusBadge(false);
                    }
                }
            } else {
                resp = await customFetch("data/network.json");
                if (typeof ApiClient !== "undefined" && typeof ApiClient.updateConnectionStatusBadge === "function") {
                    ApiClient.updateConnectionStatusBadge(false);
                }
            }
            if (!resp || !resp.ok) throw new Error("Error cargando topología de la red SMyT");
            const data = await resp.json();
            this.hydrate(data);

            // Re-aplicar capas de edición guardadas por el usuario en localStorage
            if (typeof ApiClient !== "undefined" && typeof ApiClient.applyStoredEditsToStore === "function") {
                ApiClient.applyStoredEditsToStore();
            }
            if (typeof ApiClient !== "undefined" && typeof ApiClient.autoCircularizeLineAIfNeeded === "function") {
                try {
                    ApiClient.autoCircularizeLineAIfNeeded();
                } catch (err) {
                    console.warn("No se pudo auto-rectificar Línea A:", err);
                }
            }
            return data;
        },

        hydrate(data) {
            this.lines = data.lines || [];
            this.stations = data.stations || [];
            const prevById = new Map((this.alerts || []).map(a => [String(a.id), a]));
            const realtimeOnly = (this.alerts || []).filter(
                a => typeof a.id === "string" && (a.id.startsWith("rt-") || a.id.startsWith("weather-") || a.id.startsWith("local-"))
            );
            const serverAlerts = (data.alerts || []).map(sa => {
                const prev = prevById.get(String(sa.id));
                if (!prev) return sa;
                return {
                    ...sa,
                    createdAtMs: prev.createdAtMs,
                    ttlSec: prev.ttlSec,
                    originalSeverity: prev.originalSeverity || sa.severity
                };
            });
            this.alerts = [...realtimeOnly, ...serverAlerts];
            if (typeof RealtimeAlertEngine !== "undefined" && typeof RealtimeAlertEngine.ensureAllAlertsHaveTtl === "function") {
                RealtimeAlertEngine.ensureAllAlertsHaveTtl(false);
            }
            this.kpis = data.kpis || {};
            this.ridershipAnalytics = data.ridership_analytics_35m || null;

            this.linesByCode.clear();
            for (const ln of this.lines) {
                this.linesByCode.set(ln.code, ln);
            }
            if (this.lines.length > 0 && (!this.activeLineCode || !this.linesByCode.has(this.activeLineCode))) {
                this.activeLineCode = this.lines[0].code;
            }

            this.stationsById.clear();
            for (const st of this.stations) {
                if (!st.line_statuses || typeof st.line_statuses !== "object") {
                    st.line_statuses = {};
                }
                this.stationsById.set(st.id, st);
            }
            for (const ln of this.lines) {
                for (const sp of (ln.stops || [])) {
                    const st = this.stationsById.get(sp.station_id);
                    if (st && st.line_statuses[ln.code] === undefined && sp.segment_status) {
                        st.line_statuses[ln.code] = sp.segment_status;
                    }
                }
            }

            this.sortedStations = [...this.stations].sort((a, b) => a.name.localeCompare(b.name, "es"));

            this.transferCorridors = [];
            this.transferCorridorsById.clear();
            const rawCorrs = Array.isArray(data.transfer_corridors) ? data.transfer_corridors : [];
            const storedCorrs = (typeof ApiClient !== "undefined" && typeof ApiClient.getStoredEdits === "function")
                ? (ApiClient.getStoredEdits().transferCorridors || [])
                : [];
            const combinedCorrs = [...rawCorrs];
            for (const sc of storedCorrs) {
                const idx = combinedCorrs.findIndex(c => c.id === sc.id);
                if (idx >= 0) {
                    combinedCorrs[idx] = { ...combinedCorrs[idx], ...sc };
                } else {
                    combinedCorrs.push(sc);
                }
            }
            for (const c of combinedCorrs) {
                if (!c.status) c.status = "operational";
                this.transferCorridors.push(c);
                this.transferCorridorsById.set(c.id, c);
            }
        },

        toggleLineVisibility(lineCode) {
            const code = String(lineCode).trim();
            if (this.hiddenLines.has(code)) {
                this.hiddenLines.delete(code);
                return true; // Ahora es visible
            } else {
                this.hiddenLines.add(code);
                return false; // Ahora está oculta
            }
        },

        hideLine(lineCode) {
            this.hiddenLines.add(String(lineCode).trim());
        },

        showLine(lineCode) {
            this.hiddenLines.delete(String(lineCode).trim());
        },

        isLineHidden(lineCode) {
            return this.hiddenLines.has(String(lineCode).trim());
        },

        showAllLines() {
            this.hiddenLines.clear();
        },

        hideAllLines() {
            this.hiddenLines = new Set(this.lines.map(l => l.code));
        },

        setDistanceScale(scale) {
            this.distanceScale = Math.max(0.5, Math.min(3.0, Number(scale) || 1.0));
        },

        addTransferCorridor(corr) {
            if (!corr || !corr.id) return;
            const existingIdx = this.transferCorridors.findIndex(c => c.id === corr.id);
            if (existingIdx >= 0) {
                this.transferCorridors[existingIdx] = corr;
            } else {
                this.transferCorridors.push(corr);
            }
            this.transferCorridorsById.set(corr.id, corr);
        },

        removeTransferCorridor(corrId) {
            this.transferCorridors = this.transferCorridors.filter(c => c.id !== corrId);
            this.transferCorridorsById.delete(corrId);
        },

        getCorridorsForStation(stId) {
            const numId = Number(stId);
            return this.transferCorridors.filter(c =>
                Number(c.station1_id || c.from_station_id || c.fromStationId) === numId ||
                Number(c.station2_id || c.to_station_id || c.toStationId) === numId
            );
        },

        getSortedStations() {
            if (!this.sortedStations || this.sortedStations.length !== this.stations.length) {
                this.sortedStations = [...this.stations].sort((a, b) => a.name.localeCompare(b.name, "es"));
            }
            return this.sortedStations;
        },

        createCorrespondencePayload(stationId, targetLineOrStation2) {
            if (Array.isArray(targetLineOrStation2)) {
                return {
                    station_id: stationId,
                    target_line_codes: targetLineOrStation2.map(c => String(c).trim().toUpperCase()),
                };
            }
            if (typeof targetLineOrStation2 === "string") {
                return {
                    station_id: stationId,
                    target_line_code: targetLineOrStation2.trim().toUpperCase(),
                };
            }
            return {
                station_id: stationId,
                station_id_2: targetLineOrStation2,
            };
        }
    };

    // =========================================================================
    // 1B. CLIENTE DE API CON PERSISTENCIA DUAL (ONLINE / BACKEND + OFFLINE / GITHUB PAGES)
    // =========================================================================
    function fitCircleKasa(pts) {
        const n = Array.isArray(pts) ? pts.length : 0;
        if (n === 0) return { cx: 2120.0, cy: 1860.0, R: 1100.0 };
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        let sx = 0, sy = 0;
        for (const p of pts) {
            const x = Number(p[0]) || 0;
            const y = Number(p[1]) || 0;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            sx += x;
            sy += y;
        }
        const bbCx = 0.5 * (minX + maxX);
        const bbCy = 0.5 * (minY + maxY);
        const bbSpan = Math.max(1.0, maxX - minX, maxY - minY);
        if (n < 3) {
            const meanR = Math.max(40.0, pts.reduce((acc, p) => acc + Math.hypot(Number(p[0]) - bbCx, Number(p[1]) - bbCy), 0) / n);
            return { cx: bbCx, cy: bbCy, R: meanR };
        }
        const mx = sx / n;
        const my = sy / n;
        let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
        for (const p of pts) {
            const u = Number(p[0]) - mx;
            const v = Number(p[1]) - my;
            suu += u * u;
            suv += u * v;
            svv += v * v;
            suuu += u * u * u;
            svvv += v * v * v;
            suvv += u * v * v;
            svuu += v * u * u;
        }
        const det = suu * svv - suv * suv;
        let cx = bbCx;
        let cy = bbCy;
        if (Math.abs(det) >= 1e-6) {
            const rhs1 = 0.5 * (suuu + suvv);
            const rhs2 = 0.5 * (svvv + svuu);
            const uc = (rhs1 * svv - rhs2 * suv) / det;
            const vc = (suu * rhs2 - suv * rhs1) / det;
            const candX = mx + uc;
            const candY = my + vc;
            if (Number.isFinite(candX) && Number.isFinite(candY) && Math.hypot(candX - bbCx, candY - bbCy) <= 0.6 * bbSpan) {
                cx = candX;
                cy = candY;
            }
        }
        const sumR = pts.reduce((acc, p) => acc + Math.hypot(Number(p[0]) - cx, Number(p[1]) - cy), 0);
        return { cx, cy, R: sumR / n };
    }

    const TAN_22_5 = Math.tan((22.5 * Math.PI) / 180.0);

    function normStationId(id) {
        if (typeof id === "number" && Number.isFinite(id)) return id;
        const s = String(id ?? "").trim();
        if (/^-?\d+$/.test(s)) return Number(s);
        return s;
    }

    function sanitizeWaypoints(raw) {
        if (!Array.isArray(raw)) return [];
        const clean = [];
        for (const w of raw) {
            if (Array.isArray(w) && w.length >= 2) {
                const wx = Number(w[0]), wy = Number(w[1]);
                if (Number.isFinite(wx) && Number.isFinite(wy)) {
                    clean.push([wx, wy]);
                }
            }
        }
        return clean;
    }

    function pointInPolygon(x, y, poly) {
        const n = Array.isArray(poly) ? poly.length : 0;
        if (n < 3) return false;
        let inside = false;
        for (let i = 0, j = n - 1; i < n; j = i++) {
            const xi = poly[i][0], yi = poly[i][1];
            const xj = poly[j][0], yj = poly[j][1];
            if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) + 1e-12) + xi)) {
                inside = !inside;
            }
        }
        return inside;
    }

    function octilinearDeviationDeg(dx, dy) {
        const ang = (((Math.atan2(dy, dx) * 180.0) / Math.PI) % 360.0 + 360.0) % 360.0;
        return Math.abs(((ang + 22.5) % 45.0) - 22.5);
    }

    function classifyOctilinearAxis(dx, dy) {
        const adx = Math.abs(dx);
        const ady = Math.abs(dy);
        if (ady <= adx * TAN_22_5) return "H";
        if (adx <= ady * TAN_22_5) return "V";
        return (dx * dy) >= 0 ? "D+" : "D-";
    }

    function computeOctilinearConnectorWaypoints(pFrom, pTo, cx, cy, radius, keepInside) {
        if (!Array.isArray(pFrom) || !Array.isArray(pTo) || pFrom.length < 2 || pTo.length < 2) return [];
        const x1 = Number(pFrom[0]), y1 = Number(pFrom[1]);
        const x2 = Number(pTo[0]), y2 = Number(pTo[1]);
        if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return [];
        const dx = x2 - x1;
        const dy = y2 - y1;
        const adx = Math.abs(dx);
        const ady = Math.abs(dy);
        if (adx < 1.0 || ady < 1.0 || Math.abs(adx - ady) < 1.0) return [];
        const sx = dx >= 0 ? 1.0 : -1.0;
        const sy = dy >= 0 ? 1.0 : -1.0;
        const wpA = adx >= ady
            ? [Math.round((x2 - sx * ady) * 10) / 10, Math.round(y1 * 10) / 10]
            : [Math.round(x1 * 10) / 10, Math.round((y2 - sy * adx) * 10) / 10];
        const wpB = adx >= ady
            ? [Math.round((x1 + sx * ady) * 10) / 10, Math.round(y2 * 10) / 10]
            : [Math.round(x2 * 10) / 10, Math.round((y1 + sy * adx) * 10) / 10];
        const ort1 = [Math.round(x1 * 10) / 10, Math.round(y2 * 10) / 10];
        const ort2 = [Math.round(x2 * 10) / 10, Math.round(y1 * 10) / 10];
        const ra = Math.hypot(wpA[0] - cx, wpA[1] - cy);
        const rb = Math.hypot(wpB[0] - cx, wpB[1] - cy);
        if (keepInside) {
            if (ra < radius - 6.0) return [wpA];
            if (rb < radius - 6.0) return [wpB];
            return Math.hypot(ort1[0] - cx, ort1[1] - cy) <= Math.hypot(ort2[0] - cx, ort2[1] - cy) ? [ort1] : [ort2];
        }
        if (rb > radius + 6.0) return [wpB];
        if (ra > radius + 6.0) return [wpA];
        return Math.hypot(ort1[0] - cx, ort1[1] - cy) >= Math.hypot(ort2[0] - cx, ort2[1] - cy) ? [ort1] : [ort2];
    }

    function rectifyInteriorOctilinear(interiorIds, coordsById, allSegments, cx, cy, refRadius) {
        if (!interiorIds || interiorIds.size === 0) return { rectCoords: new Map(), rectWps: new Map() };
        const nodes = new Map();
        const origNodes = new Map();
        const isCore = new Map();
        const coreLimit = 0.55 * Math.max(120.0, refRadius);
        for (const nid of interiorIds) {
            const p = coordsById.get(nid);
            if (!Array.isArray(p) || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
            nodes.set(nid, [p[0], p[1]]);
            origNodes.set(nid, [p[0], p[1]]);
            isCore.set(nid, Math.hypot(p[0] - cx, p[1] - cy) <= coreLimit);
        }

        const segChains = new Map();
        const edges = [];
        let wpCounter = 0;
        for (const seg of allSegments) {
            if (!nodes.has(seg.uId) || !nodes.has(seg.vId)) continue;
            const chain = [seg.uId];
            for (const wp of sanitizeWaypoints(seg.wps)) {
                const vid = `__wp_${wpCounter++}`;
                const wx = wp[0], wy = wp[1];
                nodes.set(vid, [wx, wy]);
                origNodes.set(vid, [wx, wy]);
                isCore.set(vid, Math.hypot(wx - cx, wy - cy) <= coreLimit);
                chain.push(vid);
            }
            chain.push(seg.vId);
            segChains.set(seg.segKey, chain);
            for (let i = 0; i < chain.length - 1; i++) {
                const a = chain[i], b = chain[i + 1];
                const pa = nodes.get(a), pb = nodes.get(b);
                if (!pa || !pb) continue;
                const dx = pb[0] - pa[0], dy = pb[1] - pa[1];
                if (Math.hypot(dx, dy) < 1.0) continue;
                edges.push([a, b, classifyOctilinearAxis(dx, dy)]);
            }
        }
        if (edges.length === 0) return { rectCoords: new Map(origNodes), rectWps: new Map() };

        const maxDisp = Math.max(240.0, 0.25 * Math.max(120.0, refRadius));
        for (let iter = 0; iter < 220; iter++) {
            for (const [a, b, axis] of edges) {
                const ca = isCore.get(a), cb = isCore.get(b);
                if (ca && cb) continue;
                let fa = 0.5, fb = 0.5;
                if (ca && !cb) { fa = 0.0; fb = 1.0; }
                else if (cb && !ca) { fa = 1.0; fb = 0.0; }
                const pa = nodes.get(a), pb = nodes.get(b);
                if (axis === "H") {
                    const diff = pb[1] - pa[1];
                    pa[1] += diff * fa;
                    pb[1] -= diff * fb;
                } else if (axis === "V") {
                    const diff = pb[0] - pa[0];
                    pa[0] += diff * fa;
                    pb[0] -= diff * fb;
                } else if (axis === "D+") {
                    const err = (pb[0] - pa[0]) - (pb[1] - pa[1]);
                    pa[0] += 0.5 * err * fa;
                    pa[1] -= 0.5 * err * fa;
                    pb[0] -= 0.5 * err * fb;
                    pb[1] += 0.5 * err * fb;
                } else {
                    const err = (pb[0] - pa[0]) + (pb[1] - pa[1]);
                    pa[0] += 0.5 * err * fa;
                    pa[1] += 0.5 * err * fa;
                    pb[0] -= 0.5 * err * fb;
                    pb[1] -= 0.5 * err * fb;
                }
            }
            for (const [nid, pos] of nodes.entries()) {
                const orig = origNodes.get(nid);
                const dxo = pos[0] - orig[0], dyo = pos[1] - orig[1];
                const dist = Math.hypot(dxo, dyo);
                if (dist > maxDisp) {
                    const sc = maxDisp / dist;
                    pos[0] = orig[0] + dxo * sc;
                    pos[1] = orig[1] + dyo * sc;
                }
            }
        }

        const rectCoords = new Map();
        for (const [nid, pos] of nodes.entries()) {
            if (typeof nid !== "string" || !nid.startsWith("__wp_")) {
                rectCoords.set(nid, [Math.round(pos[0] * 2.0) / 2.0, Math.round(pos[1] * 2.0) / 2.0]);
            }
        }
        const rectWps = new Map();
        for (const [segKey, chain] of segChains.entries()) {
            const rebuilt = [];
            for (let i = 0; i < chain.length - 1; i++) {
                const a = chain[i], b = chain[i + 1];
                const pa = rectCoords.has(a) ? rectCoords.get(a) : [Math.round(nodes.get(a)[0] * 2.0) / 2.0, Math.round(nodes.get(a)[1] * 2.0) / 2.0];
                const pb = rectCoords.has(b) ? rectCoords.get(b) : [Math.round(nodes.get(b)[0] * 2.0) / 2.0, Math.round(nodes.get(b)[1] * 2.0) / 2.0];
                const dx = pb[0] - pa[0], dy = pb[1] - pa[1];
                if (Math.hypot(dx, dy) >= 1.0 && octilinearDeviationDeg(dx, dy) > 0.45) {
                    rebuilt.push(...computeOctilinearConnectorWaypoints(pa, pb, cx, cy, refRadius * 2.0, true));
                }
                if (i + 1 < chain.length - 1) {
                    rebuilt.push([Math.round(pb[0] * 10) / 10, Math.round(pb[1] * 10) / 10]);
                }
            }
            rectWps.set(segKey, rebuilt);
        }
        return { rectCoords, rectWps };
    }

    // Helper: Distancia mínima punto-segmento y punto-polilínea para inserción topológica por cercanía
    function pointToSegmentDist(px, py, ax, ay, bx, by) {
        const dx = bx - ax;
        const dy = by - ay;
        const lenSq = dx * dx + dy * dy;
        if (lenSq <= 1e-6) return Math.hypot(px - ax, py - ay);
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
        const projX = ax + t * dx;
        const projY = ay + t * dy;
        return Math.hypot(px - projX, py - projY);
    }

    function pointToPolylineDist(px, py, pts) {
        if (!pts || pts.length === 0) return Infinity;
        if (pts.length === 1) return Math.hypot(px - pts[0][0], py - pts[0][1]);
        let best = Infinity;
        for (let k = 0; k < pts.length - 1; k++) {
            const d = pointToSegmentDist(px, py, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]);
            if (d < best) best = d;
        }
        return best;
    }

    function findBestInsertionForLine(lineCode, x, y, preferredS1Id = null, preferredS2Id = null) {
        const ln = NetworkStore.linesByCode.get(lineCode);
        if (!ln || !Array.isArray(ln.stops) || ln.stops.length === 0) {
            return { branch: "main", insertIdx: 0, splitStopIdx: -1, s1Id: null, s2Id: null, dist: 0 };
        }
        const px = Number(x);
        const py = Number(y);

        if (preferredS1Id && preferredS2Id) {
            const i1 = ln.stops.findIndex(s => Number(s.station_id) === Number(preferredS1Id));
            const i2 = ln.stops.findIndex(s => Number(s.station_id) === Number(preferredS2Id));
            if (i1 >= 0 && i2 >= 0 && (ln.stops[i1].branch || "main") === (ln.stops[i2].branch || "main")) {
                const minIdx = Math.min(i1, i2);
                const maxIdx = Math.max(i1, i2);
                const insertIdx = (maxIdx === minIdx + 1) ? maxIdx : minIdx + 1;
                return {
                    branch: ln.stops[minIdx].branch || "main",
                    insertIdx,
                    splitStopIdx: minIdx,
                    s1Id: ln.stops[minIdx].station_id,
                    s2Id: ln.stops[maxIdx].station_id,
                    dist: 0
                };
            }
        }

        // Agrupar por rama preservando el índice global en ln.stops
        const branches = new Map();
        ln.stops.forEach((stop, globalIdx) => {
            const b = stop.branch || "main";
            if (!branches.has(b)) branches.set(b, []);
            branches.get(b).push({ stop, globalIdx });
        });

        let bestOverall = null;
        for (const [branchName, entries] of branches.entries()) {
            const n = entries.length;
            if (n === 1) {
                const st0 = NetworkStore.stationsById.get(entries[0].stop.station_id) || entries[0].stop;
                const d0 = Math.hypot(px - Number(st0.x), py - Number(st0.y));
                const cand = {
                    cost: d0,
                    branch: branchName,
                    insertIdx: entries[0].globalIdx + 1,
                    splitStopIdx: -1,
                    s1Id: entries[0].stop.station_id,
                    s2Id: null,
                    dist: d0
                };
                if (!bestOverall || cand.cost < bestOverall.cost) bestOverall = cand;
                continue;
            }

            let nearestIdx = 0;
            let minStDist = Infinity;
            for (let i = 0; i < n; i++) {
                const st = NetworkStore.stationsById.get(entries[i].stop.station_id) || entries[i].stop;
                const d = Math.hypot(px - Number(st.x), py - Number(st.y));
                if (d < minStDist) {
                    minStDist = d;
                    nearestIdx = i;
                }
            }

            const isCirc = Boolean(ln.is_circular && branchName === "main");
            const segLimit = isCirc ? n : (n - 1);
            let bestSegCand = null;
            let bestSegDist = Infinity;

            for (let i = 0; i < segLimit; i++) {
                const eA = entries[i];
                const eB = entries[(i + 1) % n];
                const stA = NetworkStore.stationsById.get(eA.stop.station_id) || eA.stop;
                const stB = NetworkStore.stationsById.get(eB.stop.station_id) || eB.stop;
                const ax = Number(stA.x), ay = Number(stA.y);
                const bx = Number(stB.x), by = Number(stB.y);
                const wps = Array.isArray(eA.stop.waypoints) ? eA.stop.waypoints : [];
                const pts = [[ax, ay], ...wps.map(w => [Number(w[0]), Number(w[1])]), [bx, by]];
                const segDist = pointToPolylineDist(px, py, pts);
                const direct = Math.hypot(bx - ax, by - ay);
                const detour = (Math.hypot(px - ax, py - ay) + Math.hypot(bx - px, by - py)) - direct;
                const cost = (segDist * 1.4) + (detour * 0.6);

                if (!bestSegCand || cost < bestSegCand.cost) {
                    bestSegDist = segDist;
                    bestSegCand = {
                        cost,
                        branch: branchName,
                        insertIdx: eA.globalIdx + 1,
                        splitStopIdx: eA.globalIdx,
                        s1Id: eA.stop.station_id,
                        s2Id: eB.stop.station_id,
                        dist: segDist
                    };
                }
            }

            let chosen = bestSegCand;
            if (!isCirc) {
                if (nearestIdx === 0) {
                    const s0 = NetworkStore.stationsById.get(entries[0].stop.station_id) || entries[0].stop;
                    const s1 = NetworkStore.stationsById.get(entries[1].stop.station_id) || entries[1].stop;
                    const vx = px - Number(s0.x), vy = py - Number(s0.y);
                    const ix = Number(s1.x) - Number(s0.x), iy = Number(s1.y) - Number(s0.y);
                    const d0 = Math.hypot(vx, vy);
                    if ((vx * ix + vy * iy) < 0 && d0 <= (bestSegDist * 1.05 + 1e-6)) {
                        const termCand = {
                            cost: d0,
                            branch: branchName,
                            insertIdx: entries[0].globalIdx,
                            splitStopIdx: -1,
                            s1Id: entries[0].stop.station_id,
                            s2Id: null,
                            dist: d0
                        };
                        if (!chosen || termCand.cost <= chosen.cost) chosen = termCand;
                    }
                }
                if (nearestIdx === n - 1) {
                    const sn = NetworkStore.stationsById.get(entries[n - 1].stop.station_id) || entries[n - 1].stop;
                    const sp = NetworkStore.stationsById.get(entries[n - 2].stop.station_id) || entries[n - 2].stop;
                    const vx = px - Number(sn.x), vy = py - Number(sn.y);
                    const ix = Number(sp.x) - Number(sn.x), iy = Number(sp.y) - Number(sn.y);
                    const dn = Math.hypot(vx, vy);
                    if ((vx * ix + vy * iy) < 0 && dn <= (bestSegDist * 1.05 + 1e-6)) {
                        const termCand = {
                            cost: dn,
                            branch: branchName,
                            insertIdx: entries[n - 1].globalIdx + 1,
                            splitStopIdx: -1,
                            s1Id: entries[n - 1].stop.station_id,
                            s2Id: null,
                            dist: dn
                        };
                        if (!chosen || termCand.cost <= chosen.cost) chosen = termCand;
                    }
                }
            }

            if (chosen && (!bestOverall || chosen.cost < bestOverall.cost)) {
                bestOverall = chosen;
            }
        }

        return bestOverall || { branch: "main", insertIdx: ln.stops.length, splitStopIdx: -1, s1Id: null, s2Id: null, dist: 0 };
    }

    function findBestSegmentForPoint(lineCode, x, y, maxDistance = 75) {
        const res = findBestInsertionForLine(lineCode, x, y);
        if (!res || res.s1Id == null || res.s2Id == null) return null;
        return (res.dist <= maxDistance) ? res : null;
    }

    const ApiClient = {
        STORAGE_KEY: "simma_user_network_edits_v1",
        isServerAvailable: null,

        getApiBase() {
            if (typeof window === "undefined") return "";
            try {
                const stored = localStorage.getItem("metrito_api_url");
                if (stored && stored.trim()) {
                    return stored.trim().replace(/\/+$/, "");
                }
                if (window.METRITO_API_URL && window.METRITO_API_URL.trim()) {
                    return window.METRITO_API_URL.trim().replace(/\/+$/, "");
                }
            } catch (e) {}
            if (typeof window !== "undefined" && window.location.hostname.includes("vercel.app")) {
                return "";
            }
            return "";
        },

        setApiBase(url) {
            try {
                if (!url || !url.trim()) {
                    localStorage.removeItem("metrito_api_url");
                } else {
                    localStorage.setItem("metrito_api_url", url.trim().replace(/\/+$/, ""));
                }
            } catch (e) {}
            this.updateConnectionStatusBadge();
        },

        initBadgeClickHandler() {
            if (typeof document === "undefined") return;
            const badge = document.getElementById("storageSyncBadge");
            if (!badge || badge._hasClickHandler) return;
            badge._hasClickHandler = true;
            badge.style.cursor = "pointer";
            badge.addEventListener("click", () => {
                const current = this.getApiBase();
                const input = prompt(
                    "Conectar con Base de Datos en Vercel:\n\nIngresa la URL de tu backend en Vercel (ejemplo: https://tu-proyecto.vercel.app)\no deja el campo vacío para operar en Modo Autónomo / GitHub Pages (almacenamiento local):",
                    current || ""
                );
                if (input !== null) {
                    this.setApiBase(input);
                    if (input.trim()) {
                        showToast("URL de Vercel configurada. Comprobando conexión...");
                        NetworkStore.fetchAll().then(() => {
                            showToast("✓ Conectado a Vercel y base de datos");
                        }).catch(() => {
                            showToast("No se pudo conectar a la API de Vercel. Operando en modo local.");
                        });
                    } else {
                        showToast("Modo autónomo activado (GitHub Pages + almacenamiento local).");
                        NetworkStore.fetchAll();
                    }
                }
            });
        },

        getStoredEdits() {
            try {
                const raw = localStorage.getItem(this.STORAGE_KEY);
                const obj = raw ? JSON.parse(raw) : null;
                return {
                    stations: obj?.stations || {},
                    lines: obj?.lines || {},
                    createdStations: Array.isArray(obj?.createdStations) ? obj.createdStations : [],
                    createdLines: Array.isArray(obj?.createdLines) ? obj.createdLines : [],
                    deletedStations: Array.isArray(obj?.deletedStations) ? obj.deletedStations : [],
                    transferCorridors: Array.isArray(obj?.transferCorridors) ? obj.transferCorridors : []
                };
            } catch (e) {
                return { stations: {}, lines: {}, createdStations: [], createdLines: [], deletedStations: [], transferCorridors: [] };
            }
        },

        saveStoredEdits(edits) {
            try {
                localStorage.setItem(this.STORAGE_KEY, JSON.stringify(edits));
                this.updateConnectionStatusBadge();
            } catch (e) {
                console.warn("No se pudo guardar en localStorage:", e);
            }
        },

        clearStoredEdits() {
            try {
                localStorage.removeItem(this.STORAGE_KEY);
                this.updateConnectionStatusBadge();
            } catch (e) {}
        },

        mergeLineEdit(edits, lineCode, patch) {
            if (!edits || !lineCode) return;
            if (!edits.lines || typeof edits.lines !== "object") edits.lines = {};
            edits.lines[lineCode] = Object.assign({}, edits.lines[lineCode] || {}, patch, {
                is_custom_modified: true
            });
            const createdLn = (edits.createdLines || []).find(l => l.code === lineCode);
            if (createdLn) {
                Object.assign(createdLn, patch, { is_custom_modified: true });
            }
        },

        updateConnectionStatusBadge(isOnline) {
            if (typeof isOnline === "boolean") {
                this.isServerAvailable = isOnline;
            }
            const badge = document.getElementById("storageSyncBadge");
            if (!badge) return;
            badge.style.cursor = "pointer";
            const edits = this.getStoredEdits();
            const editCount = (edits.createdStations?.length || 0) +
                (edits.createdLines?.length || 0) +
                Object.keys(edits.stations || {}).length +
                Object.keys(edits.lines || {}).length;

            const apiBase = this.getApiBase();
            if (this.isServerAvailable) {
                const target = apiBase ? "Vercel API" : "Servidor";
                badge.className = "storage-sync-pill online";
                badge.innerHTML = `<span class="sync-dot online"></span> Conectado a ${target} (${editCount} cambios)`;
                badge.title = `Sincronización activa con la base de datos (${apiBase || "mismo origen"}). Clic para cambiar URL de Vercel.`;
            } else if (apiBase) {
                badge.className = "storage-sync-pill local";
                badge.innerHTML = `<span class="sync-dot local"></span> Vercel desconectado (${editCount} cambios locales)`;
                badge.title = `No se pudo conectar a ${apiBase}. Clic para reconfigurar URL de Vercel.`;
            } else {
                badge.className = "storage-sync-pill local";
                badge.innerHTML = `<span class="sync-dot local"></span> GitHub Pages / Autónomo (${editCount} cambios guardados)`;
                badge.title = "Guardado local activo en el navegador. Haz clic para conectar con tu base de datos en Vercel.";
            }
        },

        applyStoredEditsToStore() {
            const edits = this.getStoredEdits();
            if (!edits) return false;
            let applied = false;

            // 0. Eliminar estaciones borradas por el usuario
            if (Array.isArray(edits.deletedStations) && edits.deletedStations.length > 0) {
                const deletedSet = new Set(edits.deletedStations.map(Number));
                const prevCount = NetworkStore.stations.length;
                NetworkStore.stations = NetworkStore.stations.filter(s => !deletedSet.has(Number(s.id)));
                for (const delId of deletedSet) {
                    NetworkStore.stationsById.delete(delId);
                }
                for (const ln of NetworkStore.lines) {
                    if (Array.isArray(ln.stops)) {
                        const prevStops = ln.stops.length;
                        ln.stops = ln.stops.filter(s => !deletedSet.has(Number(s.station_id)));
                        if (ln.stops.length !== prevStops) {
                            ln.stops.forEach((s, idx) => { s.sequence = idx; });
                            ln.declared_stations_count = ln.stops.length;
                        }
                    }
                }
                if (NetworkStore.stations.length !== prevCount) {
                    NetworkStore.sortedStations = [...NetworkStore.stations].sort((a, b) => a.name.localeCompare(b.name, "es"));
                    applied = true;
                }
            }

            // 1. Estaciones creadas por el usuario
            if (Array.isArray(edits.createdStations)) {
                for (const s of edits.createdStations) {
                    if (!NetworkStore.stationsById.has(s.id)) {
                        NetworkStore.stations.push(s);
                        NetworkStore.stationsById.set(s.id, s);
                        applied = true;
                    }
                }
            }

            // 2. Líneas creadas por el usuario
            if (Array.isArray(edits.createdLines)) {
                for (const l of edits.createdLines) {
                    if (!NetworkStore.linesByCode.has(l.code)) {
                        NetworkStore.lines.push(l);
                        NetworkStore.linesByCode.set(l.code, l);
                        applied = true;
                    }
                }
            }

            // 3. Modificaciones en estaciones existentes
            if (edits.stations && typeof edits.stations === "object") {
                for (const [stIdStr, patch] of Object.entries(edits.stations)) {
                    const stId = Number(stIdStr);
                    const st = NetworkStore.stationsById.get(stId);
                    if (st) {
                        const mergedLineStatuses = patch.line_statuses
                            ? { ...(st.line_statuses || {}), ...patch.line_statuses }
                            : (st.line_statuses || {});
                        Object.assign(st, patch);
                        st.line_statuses = mergedLineStatuses;
                        if (patch.name) {
                            st.name = patch.name;
                        }
                        if (patch.line_statuses && typeof patch.line_statuses === "object") {
                            for (const [lCode, lStatus] of Object.entries(patch.line_statuses)) {
                                const ln = NetworkStore.linesByCode.get(lCode);
                                if (ln && Array.isArray(ln.stops)) {
                                    for (const sp of ln.stops) {
                                        if (Number(sp.station_id) === stId) {
                                            sp.segment_status = lStatus;
                                        }
                                    }
                                    ln.operational_stations_count = ln.stops.filter(s => s.segment_status === "operational").length;
                                }
                            }
                        }
                        applied = true;
                    }
                }
            }

            // Sincronizar station_name en todas las paradas de línea con el nombre canónico de la estación
            for (const ln of NetworkStore.lines) {
                if (Array.isArray(ln.stops)) {
                    for (const sp of ln.stops) {
                        const st = NetworkStore.stationsById.get(sp.station_id);
                        if (st && st.name) {
                            sp.station_name = st.name;
                        }
                    }
                }
            }

            // 4. Modificaciones en líneas y trayectos
            if (edits.lines && typeof edits.lines === "object") {
                for (const [lineCode, patch] of Object.entries(edits.lines)) {
                    const ln = NetworkStore.linesByCode.get(lineCode);
                    if (ln) {
                        Object.assign(ln, patch);
                        applied = true;
                    }
                }
            }

            // Resincronizar coordenadas y nombres de paradas con las estaciones canónicas tras aplicar edits.lines
            for (const ln of NetworkStore.lines) {
                if (Array.isArray(ln.stops)) {
                    for (const sp of ln.stops) {
                        const st = NetworkStore.stationsById.get(sp.station_id);
                        if (st) {
                            sp.x = st.x;
                            sp.y = st.y;
                            sp.lat = st.lat;
                            sp.lng = st.lng;
                            if (st.name) sp.station_name = st.name;
                        }
                    }
                }
            }

            // 5. Pasillos de correspondencia peatonal
            if (Array.isArray(edits.transferCorridors) && edits.transferCorridors.length > 0) {
                for (const corr of edits.transferCorridors) {
                    NetworkStore.addTransferCorridor(corr);
                    applied = true;
                }
            }

            if (applied) {
                NetworkStore.sortedStations = [...NetworkStore.stations].sort((a, b) => a.name.localeCompare(b.name, "es"));
            }
            this.updateConnectionStatusBadge();
            return applied;
        },

        autoCircularizeLineAIfNeeded() {
            try {
                const flagKey = "simma_line_a_rectified_interior_v3";
                try {
                    if (typeof localStorage !== "undefined" && localStorage.getItem(flagKey) === "1") {
                        return false;
                    }
                } catch (e) {}

                const lineA = NetworkStore.linesByCode.get("A");
                if (!lineA || !Array.isArray(lineA.stops)) return false;

                const mainStops = lineA.stops
                    .filter(s => (s.branch || "main") === "main")
                    .sort((a, b) => Number(a.sequence) - Number(b.sequence));
                if (mainStops.length < 10) return false;

                const ringIds = new Set();
                const coords = [];
                for (const sp of mainStops) {
                    const sid = normStationId(sp.station_id);
                    const st = NetworkStore.stationsById.get(sid) || sp;
                    const sx = Number(st?.x), sy = Number(st?.y);
                    if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
                    ringIds.add(sid);
                    coords.push([sx, sy]);
                }
                if (coords.length < 10) return false;

                const hasWaypoints = mainStops.some(sp => sanitizeWaypoints(sp.waypoints).length > 0);
                const fit = fitCircleKasa(coords);
                const isPerfect = Boolean(lineA.is_circular) && !hasWaypoints && fit.R >= 40.0 && coords.every(
                    ([x, y]) => Math.abs(Math.hypot(x - fit.cx, y - fit.cy) - fit.R) <= 2.5
                );

                // Detectar si las líneas interiores quedaron deformadas por efecto ojo de pez previo
                let hasWarpedInterior = false;
                if (isPerfect) {
                    const interiorIds = new Set();
                    for (const st of NetworkStore.stations) {
                        const stId = normStationId(st.id);
                        const sx = Number(st.x), sy = Number(st.y);
                        if (!ringIds.has(stId) && Number.isFinite(sx) && Number.isFinite(sy) && pointInPolygon(sx, sy, coords)) {
                            interiorIds.add(stId);
                        }
                    }
                    for (const ln of NetworkStore.lines) {
                        const branches = new Map();
                        for (const sp of (ln.stops || [])) {
                            const bk = sp.branch || "main";
                            if (!branches.has(bk)) branches.set(bk, []);
                            branches.get(bk).push(sp);
                        }
                        for (const [bk, chain] of branches.entries()) {
                            if (ln.code === "A" && bk === "main") continue;
                            chain.sort((a, b) => Number(a.sequence) - Number(b.sequence));
                            for (let i = 0; i < chain.length - 1; i++) {
                                const s1 = chain[i], s2 = chain[i + 1];
                                const uId = normStationId(s1.station_id);
                                const vId = normStationId(s2.station_id);
                                if (!interiorIds.has(uId) || !interiorIds.has(vId)) continue;
                                const st1 = NetworkStore.stationsById.get(uId) || s1;
                                const st2 = NetworkStore.stationsById.get(vId) || s2;
                                const x1 = Number(st1?.x), y1 = Number(st1?.y);
                                const x2 = Number(st2?.x), y2 = Number(st2?.y);
                                if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) continue;
                                const pts = [[x1, y1], ...sanitizeWaypoints(s1.waypoints), [x2, y2]];
                                for (let k = 0; k < pts.length - 1; k++) {
                                    const dx = pts[k + 1][0] - pts[k][0], dy = pts[k + 1][1] - pts[k][1];
                                    if (Math.hypot(dx, dy) >= 2.0 && octilinearDeviationDeg(dx, dy) > 1.0) {
                                        hasWarpedInterior = true;
                                        break;
                                    }
                                }
                                if (hasWarpedInterior) break;
                            }
                            if (hasWarpedInterior) break;
                        }
                        if (hasWarpedInterior) break;
                    }
                }

                const needsRun = !isPerfect || hasWarpedInterior;
                if (needsRun) {
                    const opts = { morph_neighbors: true, adapt_branches: true, rectify_interior: true, expand_ring: true };
                    this.applyLocalMutation("/api/lines/A/circularize/", opts, true);
                    if (this.isServerAvailable) {
                        const apiBase = this.getApiBase();
                        const fullUrl = apiBase ? `${apiBase}/api/lines/A/circularize/` : "/api/lines/A/circularize/";
                        if (typeof fetch === "function") {
                            fetch(fullUrl, {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify(opts)
                            }).catch(() => {});
                        }
                    }
                }

                try {
                    if (typeof localStorage !== "undefined") {
                        localStorage.setItem(flagKey, "1");
                        localStorage.setItem("simma_line_a_auto_circularized_v2", "1");
                    }
                } catch (e) {}
                return needsRun;
            } catch (err) {
                console.warn("Error controlado en autoCircularizeLineAIfNeeded:", err);
                return false;
            }
        },

        async post(endpoint, payload) {
            const apiBase = this.getApiBase();
            const isStaticHost = (typeof window !== "undefined" && (window.location.hostname.includes("github.io") || window.location.protocol === "file:")) && !apiBase;

            if (!isStaticHost && this.isServerAvailable !== false) {
                try {
                    const fullUrl = apiBase ? `${apiBase}${endpoint}` : endpoint;
                    const resp = await fetch(fullUrl, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(payload || {})
                    });

                    // Si responde 405 Method Not Allowed o 404 (hosting estático):
                    if (resp.status === 405 || resp.status === 404) {
                        console.info(`Endpoint ${endpoint} no soportado (${resp.status}). Activando persistencia local.`);
                        this.isServerAvailable = false;
                        const localRes = this.applyLocalMutation(endpoint, payload, true);
                        this.updateConnectionStatusBadge(false);
                        return localRes;
                    }

                    const data = await resp.json().catch(() => ({}));
                    if (resp.ok && (data.ok !== false)) {
                        this.isServerAvailable = true;
                        this.applyLocalMutation(endpoint, payload, true);
                        this.updateConnectionStatusBadge(true);
                        return { ok: true, server: true, data };
                    }

                    if (resp.status === 400) {
                        return { ok: false, error: data.error || "Datos inválidos", status: 400 };
                    }

                    return { ok: false, error: data.error || `Error ${resp.status} del servidor`, status: resp.status };
                } catch (netErr) {
                    console.warn(`Servidor no accesible para ${endpoint}. Activando persistencia local:`, netErr);
                    this.isServerAvailable = false;
                    const localRes = this.applyLocalMutation(endpoint, payload, true);
                    this.updateConnectionStatusBadge(false);
                    return localRes;
                }
            }

            // Modo offline / GitHub Pages autónomo
            const localRes = this.applyLocalMutation(endpoint, payload, true);
            this.updateConnectionStatusBadge(false);
            return localRes;
        },

        async updateStation(stationId, payload) {
            return this.post(`/api/stations/${stationId}/update/`, payload);
        },

        async circularizeLine(lineCode, payload = {}) {
            return this.post(`/api/lines/${encodeURIComponent(lineCode)}/circularize/`, payload);
        },

        async updateLineInfrastructure(lineCode, payload) {
            return this.post(`/api/lines/${encodeURIComponent(lineCode)}/infrastructure/`, payload);
        },

        async createTransferCorridor(payload) {
            return this.post("/api/corridors/create/", payload);
        },

        async updateTransferCorridor(payload) {
            return this.post("/api/corridors/update/", payload);
        },

        async deleteTransferCorridor(corridorId) {
            return this.post("/api/corridors/delete/", { corridor_id: corridorId });
        },

        applyLocalMutation(endpoint, payload, updateStorage = true) {
            const edits = this.getStoredEdits();

            // A) Desconectar correspondencia
            if (endpoint.includes("/correspondences") && (payload?.action === "remove" || payload?.action === "delete")) {
                const stId = Number(payload.station_id);
                const lineCode = String(payload.target_line_code || "").trim();
                const st = NetworkStore.stationsById.get(stId);
                const ln = NetworkStore.linesByCode.get(lineCode);

                if (!st) return { ok: false, error: "Estación no encontrada" };

                st.lines = (st.lines || []).filter(c => String(c).trim().toUpperCase() !== lineCode.toUpperCase());
                st.is_transfer = st.lines.length > 1;
                if (Array.isArray(st.terminal_lines)) {
                    st.terminal_lines = st.terminal_lines.filter(c => String(c).trim().toUpperCase() !== lineCode.toUpperCase());
                    st.is_terminal = st.terminal_lines.length > 0;
                }
                st.is_custom_modified = true;

                if (ln && Array.isArray(ln.stops)) {
                    ln.stops = ln.stops.filter(s => s.station_id !== stId && s.station_code !== st.code);
                    const bCnt = {};
                    ln.stops.forEach(s => {
                        const b = s.branch || "main";
                        s.sequence = bCnt[b] || 0;
                        bCnt[b] = s.sequence + 1;
                    });
                    ln.declared_stations_count = ln.stops.length;
                    ln.is_custom_modified = true;

                    if (updateStorage) {
                        this.mergeLineEdit(edits, lineCode, {
                            stops: ln.stops,
                            declared_stations_count: ln.declared_stations_count
                        });
                    }
                }

                if (updateStorage) {
                    if (!edits.stations[stId]) edits.stations[stId] = {};
                    Object.assign(edits.stations[stId], {
                        name: st.name,
                        lines: st.lines,
                        is_transfer: st.is_transfer,
                        terminal_lines: st.terminal_lines,
                        is_terminal: st.is_terminal,
                        is_custom_modified: true
                    });
                    if (st.custom_color) edits.stations[stId].custom_color = st.custom_color;
                    if (Array.isArray(st.icon_tags)) edits.stations[stId].icon_tags = st.icon_tags;
                    const createdSt = (edits.createdStations || []).find(s => s.id === stId || s.code === st.code);
                    if (createdSt) {
                        createdSt.name = st.name;
                        createdSt.lines = st.lines;
                        createdSt.is_transfer = st.is_transfer;
                        createdSt.terminal_lines = st.terminal_lines;
                        createdSt.is_terminal = st.is_terminal;
                    }
                    this.saveStoredEdits(edits);
                }

                return {
                    ok: true,
                    server: false,
                    removed: true,
                    station_id: stId,
                    station_name: st.name,
                    line_code: lineCode,
                    served_lines: st.lines
                };
            }

            // B) Agregar correspondencia(s)
            if (endpoint.includes("/correspondences")) {
                const st1Id = Number(payload.station_id || payload.station1 || payload.station_id_1);
                const st2Id = Number(payload.station_id_2 || payload.station2);
                const st1 = NetworkStore.stationsById.get(st1Id);

                if (st1 && st2Id) {
                    const st2 = NetworkStore.stationsById.get(st2Id);
                    if (st2) {
                        const combinedLines = Array.from(new Set([...(st1.lines || []), ...(st2.lines || [])]));
                        st1.lines = combinedLines;
                        st2.lines = combinedLines;
                        st1.is_transfer = combinedLines.length > 1;
                        st2.is_transfer = combinedLines.length > 1;
                        st1.is_custom_modified = true;
                        st2.is_custom_modified = true;

                        // Si las estaciones tienen distancia física suficiente, generar pasillo de correspondencia auto-alineado
                        const distPx = Math.hypot(st1.x - st2.x, st1.y - st2.y);
                        let autoCorridor = null;
                        if (distPx >= 10.0) {
                            const snappedWps = (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.computeAutoAlignedCorridorWaypoints === "function")
                                ? SchematicMapEngine.computeAutoAlignedCorridorWaypoints([st1.x, st1.y], [st2.x, st2.y], "octilinear")
                                : [];
                            const polyPx = (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.computePolylineLength === "function")
                                ? SchematicMapEngine.computePolylineLength([[st1.x, st1.y], ...snappedWps, [st2.x, st2.y]])
                                : distPx;
                            const distM = Math.max(30, Math.round(polyPx * 18.5));
                            const corrId = `corridor-${Math.min(st1Id, st2Id)}-${Math.max(st1Id, st2Id)}`;
                            autoCorridor = {
                                id: corrId,
                                station1_id: st1Id,
                                station2_id: st2Id,
                                from_station_id: st1Id,
                                to_station_id: st2Id,
                                station1_name: st1.name,
                                station2_name: st2.name,
                                distance_m: distM,
                                distance_meters: distM,
                                walking_minutes: Math.max(1, Math.round(distM / 75)),
                                status: "operational",
                                waypoints: snappedWps
                            };
                            if (!edits.transferCorridors) edits.transferCorridors = [];
                            edits.transferCorridors = edits.transferCorridors.filter(c => c.id !== corrId);
                            edits.transferCorridors.push(autoCorridor);
                            NetworkStore.addTransferCorridor(autoCorridor);
                        }

                        if (updateStorage) {
                            if (!edits.stations[st1Id]) edits.stations[st1Id] = {};
                            Object.assign(edits.stations[st1Id], {
                                name: st1.name,
                                lines: st1.lines,
                                is_transfer: st1.is_transfer,
                                is_custom_modified: true
                            });
                            if (st1.custom_color) edits.stations[st1Id].custom_color = st1.custom_color;
                            if (Array.isArray(st1.terminal_lines)) edits.stations[st1Id].terminal_lines = st1.terminal_lines;
                            if (Array.isArray(st1.icon_tags)) edits.stations[st1Id].icon_tags = st1.icon_tags;

                            if (!edits.stations[st2Id]) edits.stations[st2Id] = {};
                            Object.assign(edits.stations[st2Id], {
                                name: st2.name,
                                lines: st2.lines,
                                is_transfer: st2.is_transfer,
                                is_custom_modified: true
                            });
                            if (st2.custom_color) edits.stations[st2Id].custom_color = st2.custom_color;
                            if (Array.isArray(st2.terminal_lines)) edits.stations[st2Id].terminal_lines = st2.terminal_lines;
                            if (Array.isArray(st2.icon_tags)) edits.stations[st2Id].icon_tags = st2.icon_tags;

                            const cr1 = (edits.createdStations || []).find(s => s.id === st1Id || s.code === st1.code);
                            if (cr1) {
                                cr1.name = st1.name;
                                cr1.lines = st1.lines;
                                cr1.is_transfer = st1.is_transfer;
                            }
                            const cr2 = (edits.createdStations || []).find(s => s.id === st2Id || s.code === st2.code);
                            if (cr2) {
                                cr2.name = st2.name;
                                cr2.lines = st2.lines;
                                cr2.is_transfer = st2.is_transfer;
                            }

                            this.saveStoredEdits(edits);
                        }

                        return {
                            ok: true,
                            server: false,
                            station_1: st1.name,
                            station_2: st2.name,
                            is_transfer: true,
                            combined_lines: combinedLines
                        };
                    }
                }

                if (st1) {
                    const rawLines = payload.target_line_codes || payload.target_line_code || payload.line_code || payload.lines;
                    const linesToAdd = Array.isArray(rawLines) ? rawLines : [rawLines].filter(Boolean);
                    const currentSet = new Set((st1.lines || []).map(c => String(c).trim().toUpperCase()));
                    const added = [];

                    for (const lc of linesToAdd) {
                        const codeStr = String(lc).trim().toUpperCase();
                        if (!currentSet.has(codeStr)) {
                            currentSet.add(codeStr);
                            added.push(codeStr);
                        }
                    }

                    if (added.length === 0) {
                        return { ok: false, error: "La estación ya pertenece a la(s) línea(s) seleccionada(s)." };
                    }

                    st1.lines = Array.from(currentSet);
                    st1.is_transfer = st1.lines.length > 1;
                    st1.is_custom_modified = true;

                    for (const code of added) {
                        const ln = NetworkStore.linesByCode.get(code);
                        if (ln) {
                            if (!Array.isArray(ln.stops)) ln.stops = [];
                            const hasStop = ln.stops.some(s => s.station_id === st1.id || s.station_code === st1.code);
                            if (!hasStop) {
                                const ins = findBestInsertionForLine(code, st1.x, st1.y);
                                if (ins.splitStopIdx >= 0 && ln.stops[ins.splitStopIdx]) {
                                    ln.stops[ins.splitStopIdx].waypoints = [];
                                }
                                const newStopObj = {
                                    id: Date.now() + Math.floor(Math.random() * 1000),
                                    station_id: st1.id,
                                    station_code: st1.code,
                                    station_name: st1.name,
                                    sequence: 0,
                                    branch: ins.branch || "main",
                                    segment_infrastructure: st1.infrastructure_type || "subterraneo",
                                    segment_status: st1.operational_status || "operational",
                                    depth_meters: st1.depth_meters ?? -10.0,
                                    waypoints: []
                                };
                                ln.stops.splice(ins.insertIdx, 0, newStopObj);
                                const branchCounters = {};
                                ln.stops.forEach(s => {
                                    const b = s.branch || "main";
                                    s.sequence = branchCounters[b] || 0;
                                    branchCounters[b] = s.sequence + 1;
                                });
                                ln.declared_stations_count = ln.stops.length;
                                ln.is_custom_modified = true;
                                if (updateStorage) {
                                    this.mergeLineEdit(edits, code, {
                                        stops: ln.stops,
                                        declared_stations_count: ln.declared_stations_count
                                    });
                                }
                            }
                        }
                    }

                    if (updateStorage) {
                        if (!edits.stations[st1Id]) edits.stations[st1Id] = {};
                        Object.assign(edits.stations[st1Id], {
                            name: st1.name,
                            lines: st1.lines,
                            is_transfer: st1.is_transfer,
                            is_custom_modified: true
                        });
                        if (st1.custom_color) edits.stations[st1Id].custom_color = st1.custom_color;
                        if (Array.isArray(st1.terminal_lines)) edits.stations[st1Id].terminal_lines = st1.terminal_lines;
                        if (Array.isArray(st1.icon_tags)) edits.stations[st1Id].icon_tags = st1.icon_tags;

                        const cr1 = (edits.createdStations || []).find(s => s.id === st1Id || s.code === st1.code);
                        if (cr1) {
                            cr1.name = st1.name;
                            cr1.lines = st1.lines;
                            cr1.is_transfer = st1.is_transfer;
                        }

                        this.saveStoredEdits(edits);
                    }

                    return {
                        ok: true,
                        server: false,
                        station_id: st1.id,
                        station_name: st1.name,
                        is_transfer: true,
                        added_lines: added,
                        served_lines: st1.lines,
                        total_lines_count: st1.lines.length
                    };
                }
            }

            // C) Actualizar estación
            if (endpoint.includes("/stations/") && endpoint.includes("/update/")) {
                const match = endpoint.match(/\/stations\/(\d+)\/update\//);
                const stId = match ? Number(match[1]) : Number(payload?.id);
                const st = NetworkStore.stationsById.get(stId);
                if (st) {
                    Object.assign(st, payload);
                    st.is_custom_modified = true;
                    if (payload.name) {
                        st.name = payload.name;
                        for (const ln of NetworkStore.lines) {
                            if (Array.isArray(ln.stops)) {
                                let changed = false;
                                for (const sp of ln.stops) {
                                    if (sp.station_id === stId || sp.station_code === st.code) {
                                        sp.station_name = payload.name;
                                        changed = true;
                                    }
                                }
                                if (changed && updateStorage) {
                                    if (!edits.lines[ln.code]) edits.lines[ln.code] = { stops: ln.stops, is_custom_modified: true };
                                    else edits.lines[ln.code].stops = ln.stops;
                                }
                            }
                        }
                        NetworkStore.sortedStations = null;
                    }
                    if (payload.lines !== undefined) {
                        st.lines = Array.isArray(payload.lines) ? payload.lines : [];
                        st.is_transfer = st.lines.length > 1;
                    }
                    if (payload.custom_color !== undefined) {
                        st.custom_color = payload.custom_color;
                    }
                    if (!st.line_statuses || typeof st.line_statuses !== "object") {
                        st.line_statuses = {};
                    }
                    const perLineUpdates = {};
                    if (payload.line_statuses && typeof payload.line_statuses === "object") {
                        for (const [lCode, lStatus] of Object.entries(payload.line_statuses)) {
                            if (lCode && lStatus) perLineUpdates[String(lCode).trim()] = String(lStatus).trim();
                        }
                    }
                    if (payload.target_line_code && (payload.correspondence_status || payload.segment_status)) {
                        perLineUpdates[String(payload.target_line_code).trim()] = String(payload.correspondence_status || payload.segment_status).trim();
                    }

                    const hasPerLineUpdates = Object.keys(perLineUpdates).length > 0;
                    if (payload.operational_status && !hasPerLineUpdates && !payload.station_only) {
                        for (const ln of NetworkStore.lines) {
                            if (Array.isArray(ln.stops)) {
                                let changed = false;
                                for (const sp of ln.stops) {
                                    if (sp.station_id === stId || sp.station_code === st.code) {
                                        sp.segment_status = payload.operational_status;
                                        st.line_statuses[ln.code] = payload.operational_status;
                                        changed = true;
                                    }
                                }
                                if (changed) {
                                    ln.operational_stations_count = ln.stops.filter(s => s.segment_status === "operational").length;
                                    if (updateStorage) {
                                        this.mergeLineEdit(edits, ln.code, {
                                            stops: ln.stops,
                                            operational_stations_count: ln.operational_stations_count
                                        });
                                    }
                                }
                            }
                        }
                    }
                    if (hasPerLineUpdates) {
                        for (const [lCode, stVal] of Object.entries(perLineUpdates)) {
                            st.line_statuses[lCode] = stVal;
                            const ln = NetworkStore.linesByCode.get(lCode);
                            if (ln && Array.isArray(ln.stops)) {
                                let changed = false;
                                for (const sp of ln.stops) {
                                    if (sp.station_id === stId || sp.station_code === st.code) {
                                        sp.segment_status = stVal;
                                        changed = true;
                                    }
                                }
                                if (changed) {
                                    ln.operational_stations_count = ln.stops.filter(s => s.segment_status === "operational").length;
                                    if (updateStorage) {
                                        this.mergeLineEdit(edits, ln.code, {
                                            stops: ln.stops,
                                            operational_stations_count: ln.operational_stations_count
                                        });
                                    }
                                }
                            }
                        }
                    }
                    if (payload.primary_line === "") {
                        NetworkStore.lines.forEach(ln => {
                            if (Array.isArray(ln.stops)) {
                                ln.stops = ln.stops.filter(s => s.station_id !== stId);
                                ln.declared_stations_count = ln.stops.length;
                            }
                        });
                    } else if (payload.primary_line) {
                        const ln = NetworkStore.linesByCode.get(payload.primary_line);
                        if (ln && Array.isArray(ln.stops) && !ln.stops.some(s => s.station_id === stId)) {
                            const ins = findBestInsertionForLine(payload.primary_line, st.x, st.y);
                            if (ins.splitStopIdx >= 0 && ln.stops[ins.splitStopIdx]) {
                                ln.stops[ins.splitStopIdx].waypoints = [];
                            }
                            ln.stops.splice(ins.insertIdx, 0, {
                                id: Date.now() + 1,
                                station_id: stId,
                                station_code: st.code,
                                station_name: st.name,
                                sequence: 0,
                                branch: ins.branch || "main",
                                segment_infrastructure: st.infrastructure_type || "subterraneo",
                                segment_status: st.operational_status || "operational",
                                depth_meters: st.depth_meters ?? -10.0,
                                waypoints: []
                            });
                            const branchCounters = {};
                            ln.stops.forEach(s => {
                                const b = s.branch || "main";
                                s.sequence = branchCounters[b] || 0;
                                branchCounters[b] = s.sequence + 1;
                            });
                            ln.declared_stations_count = ln.stops.length;
                        }
                    }
                    if (updateStorage) {
                        if (!edits.stations[stId]) edits.stations[stId] = {};
                        Object.assign(edits.stations[stId], payload, {
                            line_statuses: { ...(st.line_statuses || {}) },
                            is_custom_modified: true
                        });
                        if (payload.name) {
                            edits.stations[stId].name = payload.name;
                        }
                        const createdSt = (edits.createdStations || []).find(s => s.id === stId || s.code === st.code);
                        if (createdSt) {
                            Object.assign(createdSt, payload, {
                                line_statuses: { ...(st.line_statuses || {}) },
                                is_custom_modified: true
                            });
                        }
                        this.saveStoredEdits(edits);
                    }
                    return { ok: true, server: false, station: st };
                }
            }

            // D) Crear estación (con soporte para inserción intermedia entre dos estaciones sin ser terminal)
            if (endpoint.includes("/stations/create/")) {
                const newId = Date.now();
                const lineCode = payload.initial_line || payload.line_code || (Array.isArray(payload.lines) && payload.lines[0]) || null;
                const newSt = {
                    id: newId,
                    code: payload.code || `estacion-custom-${newId}`,
                    name: payload.name || "Nueva Estación",
                    x: Number(payload.x) || 2120.0,
                    y: Number(payload.y) || 1860.0,
                    lat: Number(payload.lat) || 19.42,
                    lng: Number(payload.lng) || -99.15,
                    infrastructure_type: payload.infrastructure_type || "subterraneo",
                    operational_status: payload.operational_status || "operational",
                    depth_meters: Number(payload.depth_meters) || -12.0,
                    platform_type: payload.platform_type || "central",
                    platform_count: Number(payload.platform_count) || 2,
                    has_psd: Boolean(payload.has_psd),
                    is_transfer: false,
                    is_terminal: false,
                    is_premium_stop: false,
                    icon_tags: Array.isArray(payload.icon_tags) ? payload.icon_tags : [],
                    terminal_lines: [],
                    lines: lineCode ? [lineCode] : [],
                    is_user_created: true,
                    is_custom_modified: true
                };

                NetworkStore.stations.push(newSt);
                NetworkStore.stationsById.set(newSt.id, newSt);
                NetworkStore.sortedStations = [...NetworkStore.stations].sort((a, b) => a.name.localeCompare(b.name, "es"));

                if (lineCode) {
                    const ln = NetworkStore.linesByCode.get(lineCode);
                    if (ln) {
                        if (!Array.isArray(ln.stops)) ln.stops = [];
                        const reqBranch = String(payload.branch || "").trim();
                        const useCustomBranch = Boolean(reqBranch && reqBranch !== "main" && ln.network_type === "bus_articulado");
                        let ins;
                        if (useCustomBranch) {
                            const lastBranchIdx = ln.stops.reduce((acc, s, i) => ((s.branch || "main") === reqBranch ? i : acc), -1);
                            ins = {
                                branch: reqBranch,
                                insertIdx: lastBranchIdx >= 0 ? lastBranchIdx + 1 : ln.stops.length,
                                splitStopIdx: -1
                            };
                        } else {
                            const s1Id = payload.s1_id ? Number(payload.s1_id) : null;
                            const s2Id = payload.s2_id ? Number(payload.s2_id) : null;
                            ins = findBestInsertionForLine(lineCode, newSt.x, newSt.y, s1Id, s2Id);
                        }

                        const newStopObj = {
                            id: Date.now() + 1,
                            station_id: newSt.id,
                            station_code: newSt.code,
                            station_name: newSt.name,
                            sequence: 0,
                            branch: ins.branch || "main",
                            segment_infrastructure: newSt.infrastructure_type,
                            segment_status: newSt.operational_status,
                            depth_meters: newSt.depth_meters,
                            waypoints: []
                        };

                        if (ins.splitStopIdx >= 0 && ln.stops[ins.splitStopIdx]) {
                            ln.stops[ins.splitStopIdx].waypoints = [];
                        }
                        ln.stops.splice(ins.insertIdx, 0, newStopObj);
                        newSt.is_terminal = false;
                        newSt.terminal_lines = [];

                        const branchCounters = {};
                        ln.stops.forEach(s => {
                            const b = s.branch || "main";
                            s.sequence = branchCounters[b] || 0;
                            branchCounters[b] = s.sequence + 1;
                        });
                        if (useCustomBranch && ln.custom_geometry?.brt_branches?.[reqBranch]) {
                            ln.custom_geometry.brt_branches[reqBranch].terminal_station_id = newSt.id;
                        }
                        ln.declared_stations_count = ln.stops.length;
                        ln.is_custom_modified = true;
                        if (updateStorage) {
                            this.mergeLineEdit(edits, lineCode, {
                                stops: ln.stops,
                                declared_stations_count: ln.declared_stations_count,
                                custom_geometry: ln.custom_geometry
                            });
                        }
                    }
                }

                if (updateStorage) {
                    edits.createdStations.push(newSt);
                    this.saveStoredEdits(edits);
                }

                return { ok: true, server: false, station: newSt };
            }

            // E) Eliminar estación
            if (endpoint.includes("/stations/") && endpoint.includes("/delete/")) {
                const match = endpoint.match(/\/stations\/(\d+)\/delete\//);
                const stId = match ? Number(match[1]) : 0;
                NetworkStore.stations = NetworkStore.stations.filter(s => s.id !== stId);
                NetworkStore.stationsById.delete(stId);
                NetworkStore.sortedStations = [...NetworkStore.stations].sort((a, b) => a.name.localeCompare(b.name, "es"));

                for (const ln of NetworkStore.lines) {
                    if (Array.isArray(ln.stops)) {
                        ln.stops = ln.stops.filter(s => s.station_id !== stId);
                        ln.stops.forEach((s, idx) => { s.sequence = idx; });
                        ln.declared_stations_count = ln.stops.length;
                    }
                }

                if (updateStorage) {
                    if (!Array.isArray(edits.deletedStations)) edits.deletedStations = [];
                    if (!edits.deletedStations.includes(stId)) {
                        edits.deletedStations.push(stId);
                    }
                    edits.createdStations = (edits.createdStations || []).filter(s => s.id !== stId);
                    if (edits.stations) {
                        delete edits.stations[stId];
                    }
                    if (edits.lines) {
                        for (const [code, lnEdit] of Object.entries(edits.lines)) {
                            if (Array.isArray(lnEdit.stops)) {
                                lnEdit.stops = lnEdit.stops.filter(s => s.station_id !== stId);
                                lnEdit.stops.forEach((s, idx) => { s.sequence = idx; });
                            }
                        }
                    }
                    this.saveStoredEdits(edits);
                }

                return { ok: true, server: false, removed: true, deleted_id: stId };
            }

            // F) Actualizar trayecto de línea
            if (endpoint.includes("/lines/") && endpoint.includes("/route/")) {
                const match = endpoint.match(/\/lines\/([^\/]+)\/route\//);
                const lineCode = match ? decodeURIComponent(match[1]) : payload?.line_code;
                const ln = NetworkStore.linesByCode.get(lineCode);
                if (ln) {
                    if ((payload?.clear_all_waypoints || payload?.straighten_tracks) && Array.isArray(ln.stops)) {
                        const isOrthogonal = payload.straighten_orthogonal !== false;
                        const branches = {};
                        for (const s of ln.stops) {
                            const b = s.branch || "main";
                            if (!branches[b]) branches[b] = [];
                            branches[b].push(s);
                        }
                        for (const [branchName, bStops] of Object.entries(branches)) {
                            const n = bStops.length;
                            if (n < 2) continue;
                            const limit = (ln.is_circular && branchName === "main") ? n : (n - 1);
                            for (let i = 0; i < limit; i++) {
                                const s1 = bStops[i];
                                const s2 = bStops[(i + 1) % n];
                                const st1 = NetworkStore.stationsById.get(s1.station_id);
                                const st2 = NetworkStore.stationsById.get(s2.station_id);
                                if (!st1 || !st2) continue;
                                const dx = st2.x - st1.x;
                                const dy = st2.y - st1.y;
                                if (Math.abs(dy) < 1.0) {
                                    s1.waypoints = [];
                                } else if (Math.abs(dx) < 1.0) {
                                    s1.waypoints = [];
                                } else if (!isOrthogonal && Math.abs(Math.abs(dx) - Math.abs(dy)) < 1.0) {
                                    s1.waypoints = [];
                                } else {
                                    if (Math.abs(dx) >= Math.abs(dy)) {
                                        s1.waypoints = [[Math.round(st2.x * 2) / 2, Math.round(st1.y * 2) / 2]];
                                    } else {
                                        s1.waypoints = [[Math.round(st1.x * 2) / 2, Math.round(st2.y * 2) / 2]];
                                    }
                                }
                            }
                            if (!(ln.is_circular && branchName === "main") && n > 0) {
                                bStops[n - 1].waypoints = [];
                            }
                        }
                    }
                    if (payload?.stops) {
                        ln.stops = payload.stops;
                        ln.stops.forEach((s, idx) => { s.sequence = idx; });
                        ln.declared_stations_count = ln.stops.length;
                    }
                    ln.is_custom_modified = true;

                    // Sincronizar membresía de línea en estaciones afectadas
                    const currentStationIds = new Set(ln.stops.map(s => Number(s.station_id)));
                    for (const st of NetworkStore.stations) {
                        const hasLine = (st.lines || []).includes(lineCode);
                        const inCurrent = currentStationIds.has(Number(st.id));
                        if (hasLine && !inCurrent) {
                            st.lines = st.lines.filter(c => c !== lineCode);
                            st.is_transfer = st.lines.length > 1;
                            if (Array.isArray(st.terminal_lines)) {
                                st.terminal_lines = st.terminal_lines.filter(c => c !== lineCode);
                                st.is_terminal = st.terminal_lines.length > 0;
                            }
                            st.is_custom_modified = true;
                            if (updateStorage) {
                                if (!edits.stations) edits.stations = {};
                                if (!edits.stations[st.id]) edits.stations[st.id] = {};
                                Object.assign(edits.stations[st.id], {
                                    name: st.name,
                                    lines: st.lines,
                                    is_transfer: st.is_transfer,
                                    terminal_lines: st.terminal_lines,
                                    is_terminal: st.is_terminal,
                                    is_custom_modified: true
                                });
                                if (st.custom_color) edits.stations[st.id].custom_color = st.custom_color;
                                if (Array.isArray(st.icon_tags)) edits.stations[st.id].icon_tags = st.icon_tags;
                                const cr = (edits.createdStations || []).find(s => s.id === st.id || s.code === st.code);
                                if (cr) {
                                    cr.name = st.name;
                                    cr.lines = st.lines;
                                    cr.is_transfer = st.is_transfer;
                                    cr.terminal_lines = st.terminal_lines;
                                    cr.is_terminal = st.is_terminal;
                                }
                            }
                        } else if (!hasLine && inCurrent) {
                            if (!st.lines) st.lines = [];
                            st.lines.push(lineCode);
                            st.is_transfer = st.lines.length > 1;
                            st.is_custom_modified = true;
                            if (updateStorage) {
                                if (!edits.stations) edits.stations = {};
                                if (!edits.stations[st.id]) edits.stations[st.id] = {};
                                Object.assign(edits.stations[st.id], {
                                    name: st.name,
                                    lines: st.lines,
                                    is_transfer: st.is_transfer,
                                    terminal_lines: st.terminal_lines,
                                    is_terminal: st.is_terminal,
                                    is_custom_modified: true
                                });
                                if (st.custom_color) edits.stations[st.id].custom_color = st.custom_color;
                                if (Array.isArray(st.icon_tags)) edits.stations[st.id].icon_tags = st.icon_tags;
                                const cr = (edits.createdStations || []).find(s => s.id === st.id || s.code === st.code);
                                if (cr) {
                                    cr.name = st.name;
                                    cr.lines = st.lines;
                                    cr.is_transfer = st.is_transfer;
                                    cr.terminal_lines = st.terminal_lines;
                                    cr.is_terminal = st.is_terminal;
                                }
                            }
                        }
                    }

                    if (updateStorage) {
                        this.mergeLineEdit(edits, lineCode, {
                            stops: ln.stops,
                            declared_stations_count: ln.declared_stations_count
                        });
                        this.saveStoredEdits(edits);
                    }
                    return { ok: true, server: false, line_code: lineCode };
                }
            }

            // F2) Actualizar método constructivo por rango de estaciones (máximo 10 cambios por línea)
            if (endpoint.includes("/lines/") && endpoint.includes("/infrastructure/")) {
                const match = endpoint.match(/\/lines\/([^/]+)\/infrastructure\//);
                const lineCode = match ? decodeURIComponent(match[1]) : "";
                const ln = NetworkStore.linesByCode.get(lineCode);
                if (!ln) return { ok: false, error: `Línea '${lineCode}' no encontrada` };

                const infrastructure = String(payload?.infrastructure || "").trim();
                if (!INFRA_DEFAULT_DEPTHS.hasOwnProperty(infrastructure)) {
                    return { ok: false, error: `Método constructivo inválido: '${infrastructure}'.` };
                }

                const branchName = String(payload?.branch || "main").trim() || "main";
                const bStops = (ln.stops || []).filter(s => (s.branch || "main") === branchName);
                const n = bStops.length;
                if (n < 2) {
                    return { ok: false, error: `La rama '${branchName}' de Línea ${ln.code} requiere al menos 2 paradas.` };
                }

                const wholeLine = Boolean(payload?.whole_line);
                let lo = 0, hi = n - 1;
                if (!wholeLine) {
                    let i1 = payload?.from_index != null ? Number(payload.from_index) : null;
                    let i2 = payload?.to_index != null ? Number(payload.to_index) : null;
                    if (i1 === null && payload?.from_station_id != null) {
                        const fid = String(normStationId(payload.from_station_id));
                        i1 = bStops.findIndex(s => String(normStationId(s.station_id)) === fid);
                    }
                    if (i2 === null && payload?.to_station_id != null) {
                        const tid = String(normStationId(payload.to_station_id));
                        i2 = bStops.findIndex(s => String(normStationId(s.station_id)) === tid);
                    }
                    if (!Number.isInteger(i1) || !Number.isInteger(i2) || i1 < 0 || i2 < 0 || i1 >= n || i2 >= n || i1 === i2) {
                        return { ok: false, error: "Selecciona dos estaciones distintas dentro de la línea." };
                    }
                    lo = Math.min(i1, i2);
                    hi = Math.max(i1, i2);
                }

                const isCirc = Boolean(ln.is_circular && branchName === "main");
                const segSet = new Set();
                if (wholeLine) {
                    for (let idx = 0; idx < n; idx++) segSet.add(idx);
                } else {
                    for (let idx = lo; idx < hi; idx++) segSet.add(idx);
                    if (!isCirc && hi === n - 1) segSet.add(hi);
                }

                const currentTransitions = countLineInfraTransitions(ln);
                const limit = isCirc ? n : (n - 1);
                const simInfras = [];
                for (let idx = 0; idx < limit; idx++) {
                    simInfras.push(segSet.has(idx) ? infrastructure : (bStops[idx].segment_infrastructure || "subterraneo"));
                }
                const nextTransitions = countLineInfraTransitions(ln, branchName, simInfras);
                if (nextTransitions > MAX_INFRA_TRANSITIONS_PER_LINE && !(currentTransitions > MAX_INFRA_TRANSITIONS_PER_LINE && nextTransitions <= currentTransitions)) {
                    return {
                        ok: false,
                        error: `Límite excedido: máximo ${MAX_INFRA_TRANSITIONS_PER_LINE} cambios de método por línea (esta selección generaría ${nextTransitions}).`,
                        transitions_count: nextTransitions,
                        max_transitions: MAX_INFRA_TRANSITIONS_PER_LINE
                    };
                }

                const targetDepth = INFRA_DEFAULT_DEPTHS[infrastructure];
                const affectedStationIds = new Set();
                for (const idx of segSet) {
                    const sp = bStops[idx];
                    sp.segment_infrastructure = infrastructure;
                    sp.depth_meters = targetDepth;
                    affectedStationIds.add(String(normStationId(sp.station_id)));
                }
                ln.is_custom_modified = true;

                // Actualizar estaciones exclusivas de esta línea
                const otherLineStationIds = new Set();
                for (const otherLn of (NetworkStore.lines || [])) {
                    if (otherLn.code === ln.code) continue;
                    for (const osp of (otherLn.stops || [])) {
                        otherLineStationIds.add(String(normStationId(osp.station_id)));
                    }
                }
                for (const stIdStr of affectedStationIds) {
                    if (otherLineStationIds.has(stIdStr)) continue;
                    const stObj = NetworkStore.stationsById.get(normStationId(stIdStr));
                    if (stObj) {
                        stObj.infrastructure_type = infrastructure;
                        stObj.infrastructure_label = INFRA_NAMES[infrastructure] || stObj.infrastructure_label;
                        stObj.depth_meters = targetDepth;
                        stObj.is_custom_modified = true;
                        if (updateStorage) {
                            if (!edits.stations[stObj.id]) edits.stations[stObj.id] = {};
                            Object.assign(edits.stations[stObj.id], {
                                infrastructure_type: infrastructure,
                                depth_meters: targetDepth,
                                is_custom_modified: true
                            });
                        }
                    }
                }

                if (updateStorage) {
                    this.mergeLineEdit(edits, ln.code, { stops: ln.stops });
                    this.saveStoredEdits(edits);
                }

                return {
                    ok: true,
                    server: false,
                    line_code: ln.code,
                    branch: branchName,
                    infrastructure,
                    transitions_count: nextTransitions,
                    max_transitions: MAX_INFRA_TRANSITIONS_PER_LINE,
                    stretches: computeLineInfraStretches(ln, branchName)
                };
            }

            // G) Actualizar waypoints de tramo
            if (endpoint.includes("/line-segments/") && endpoint.includes("/waypoints/")) {
                const match = endpoint.match(/\/line-segments\/(\d+)\/waypoints\//);
                const lsId = match ? Number(match[1]) : 0;
                for (const ln of NetworkStore.lines) {
                    if (Array.isArray(ln.stops)) {
                        const stop = ln.stops.find(s => s.id === lsId);
                        if (stop) {
                            stop.waypoints = payload.waypoints || [];
                            ln.is_custom_modified = true;
                            if (updateStorage) {
                                this.mergeLineEdit(edits, ln.code, { stops: ln.stops });
                                this.saveStoredEdits(edits);
                            }
                            return { ok: true, server: false, id: lsId, waypoints: stop.waypoints };
                        }
                    }
                }
                return { ok: true, server: false };
            }

            // H) Crear nueva línea
            if (endpoint.includes("/lines/create/")) {
                const newLine = {
                    id: Date.now(),
                    code: payload.code,
                    name: payload.name,
                    color: payload.color || "#0052ff",
                    text_color: "#ffffff",
                    network_type: payload.network_type || "metro",
                    line_subtype: payload.line_subtype || "convencional",
                    status: "operational",
                    frequency_seconds: 180,
                    stops: [],
                    is_user_created: true,
                    is_custom_modified: true
                };
                NetworkStore.lines.push(newLine);
                NetworkStore.linesByCode.set(newLine.code, newLine);

                if (updateStorage) {
                    edits.createdLines.push(newLine);
                    this.saveStoredEdits(edits);
                }
                return { ok: true, server: false, line: newLine };
            }

            // H2) Gestionar Ramales y Terminales Ramal (Exclusivo BRT)
            if (endpoint.includes("/brt/branches/create/")) {
                const lineCode = String(payload?.line_code || "").trim().toUpperCase();
                const ln = NetworkStore.linesByCode.get(lineCode);
                if (!ln) return { ok: false, error: `La línea '${lineCode}' no existe.` };
                if (ln.network_type !== "bus_articulado") {
                    return { ok: false, error: "Los ramales y terminales ramal solo están disponibles para sistemas BRT (Autobuses Articulados)." };
                }

                const action = String(payload?.action || "create_branch").toLowerCase();
                if (!ln.custom_geometry || typeof ln.custom_geometry !== "object") ln.custom_geometry = {};
                if (!ln.custom_geometry.brt_branches) ln.custom_geometry.brt_branches = {};
                if (!Array.isArray(ln.custom_geometry.brt_branch_terminals)) ln.custom_geometry.brt_branch_terminals = [];

                if (action === "toggle_branch_terminal") {
                    const stId = Number(payload.station_id);
                    const list = ln.custom_geometry.brt_branch_terminals;
                    const idx = list.indexOf(stId);
                    let isBranchTerm = false;
                    if (idx >= 0) {
                        list.splice(idx, 1);
                    } else {
                        list.push(stId);
                        isBranchTerm = true;
                    }
                    ln.is_custom_modified = true;
                    if (updateStorage) {
                        this.mergeLineEdit(edits, ln.code, { custom_geometry: ln.custom_geometry });
                        this.saveStoredEdits(edits);
                    }
                    return { ok: true, server: false, line_code: ln.code, station_id: stId, is_branch_terminal: isBranchTerm, custom_geometry: ln.custom_geometry };
                }

                if (action === "delete_branch") {
                    const bCode = String(payload.branch_code || payload.branch || "").trim();
                    if (!bCode || bCode === "main") return { ok: false, error: "No se puede eliminar la rama principal." };
                    ln.stops = (ln.stops || []).filter(s => (s.branch || "main") !== bCode);
                    delete ln.custom_geometry.brt_branches[bCode];
                    ln.declared_stations_count = ln.stops.length;
                    ln.is_custom_modified = true;
                    if (updateStorage) {
                        this.mergeLineEdit(edits, ln.code, {
                            stops: ln.stops,
                            declared_stations_count: ln.declared_stations_count,
                            custom_geometry: ln.custom_geometry
                        });
                        this.saveStoredEdits(edits);
                    }
                    return { ok: true, server: false, deleted_branch: bCode, line_code: ln.code };
                }

                // Crear ramal nuevo desde hub_station_id
                const hubId = Number(payload.hub_station_id || payload.terminal_station_id || payload.station_id);
                const hubSt = NetworkStore.stationsById.get(hubId);
                if (!hubSt) return { ok: false, error: "La estación terminal ramal no existe." };

                const direction = String(payload.direction || "").trim();
                const rawLabel = String(payload.branch_label || payload.label || "").trim() || (direction ? `Ramal ${direction}` : `Ramal ${Object.keys(ln.custom_geometry.brt_branches).length + 1}`);
                let slug = rawLabel.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "ramal_1";
                if (slug === "main") slug = "ramal_ext";
                let branchCode = slug.slice(0, 36);
                let sfx = 2;
                while (ln.custom_geometry.brt_branches[branchCode] || (ln.stops || []).some(s => (s.branch || "main") === branchCode)) {
                    branchCode = `${slug.slice(0, 32)}_${sfx++}`;
                }

                if (!Array.isArray(ln.stops)) ln.stops = [];
                if (!ln.stops.some(s => Number(s.station_id) === hubId)) {
                    ln.stops.push({
                        id: Date.now() + 1,
                        station_id: hubId,
                        station_code: hubSt.code,
                        station_name: hubSt.name,
                        sequence: ln.stops.filter(s => (s.branch || "main") === "main").length,
                        branch: "main",
                        segment_infrastructure: hubSt.infrastructure_type || "superficial",
                        segment_status: hubSt.operational_status || "operational",
                        depth_meters: hubSt.depth_meters ?? 0,
                        waypoints: []
                    });
                }

                ln.stops.push({
                    id: Date.now() + 2,
                    station_id: hubId,
                    station_code: hubSt.code,
                    station_name: hubSt.name,
                    sequence: 0,
                    branch: branchCode,
                    segment_infrastructure: hubSt.infrastructure_type || "superficial",
                    segment_status: hubSt.operational_status || "operational",
                    depth_meters: hubSt.depth_meters ?? 0,
                    waypoints: []
                });

                if (!ln.custom_geometry.brt_branch_terminals.includes(hubId)) {
                    ln.custom_geometry.brt_branch_terminals.push(hubId);
                }
                const branchObj = {
                    code: branchCode,
                    label: rawLabel,
                    direction: direction || rawLabel,
                    hub_station_id: hubId,
                    hub_station_name: hubSt.name,
                    terminal_station_id: hubId
                };
                ln.custom_geometry.brt_branches[branchCode] = branchObj;
                ln.declared_stations_count = ln.stops.length;
                ln.is_custom_modified = true;

                if (updateStorage) {
                    this.mergeLineEdit(edits, ln.code, {
                        stops: ln.stops,
                        declared_stations_count: ln.declared_stations_count,
                        custom_geometry: ln.custom_geometry
                    });
                    this.saveStoredEdits(edits);
                }
                return { ok: true, server: false, line_code: ln.code, branch_code: branchCode, branch: branchObj, custom_geometry: ln.custom_geometry };
            }

            // I) Conectar tramo entre estaciones
            if (endpoint.includes("/line-segments/create/")) {
                const lineCode = payload.line_code;
                const fromId = Number(payload.from_station_id);
                const toId = Number(payload.to_station_id);
                const ln = NetworkStore.linesByCode.get(lineCode);
                const st1 = NetworkStore.stationsById.get(fromId);
                const st2 = NetworkStore.stationsById.get(toId);

                if (ln && st1 && st2) {
                    if (!Array.isArray(ln.stops)) ln.stops = [];
                    const reqBranch = String(payload.branch || "").trim();
                    const useCustomBranch = Boolean(reqBranch && reqBranch !== "main" && ln.network_type === "bus_articulado");
                    const fromIdx = useCustomBranch
                        ? ln.stops.findIndex(s => s.station_id === fromId && (s.branch || "main") === reqBranch)
                        : ln.stops.findIndex(s => s.station_id === fromId);
                    const toIdx = useCustomBranch
                        ? ln.stops.findIndex(s => s.station_id === toId && (s.branch || "main") === reqBranch)
                        : ln.stops.findIndex(s => s.station_id === toId);

                    const computeOrthoWps = (a, b) => {
                        const dx = b.x - a.x;
                        const dy = b.y - a.y;
                        if (Math.abs(dy) < 1.0 || Math.abs(dx) < 1.0) return [];
                        return Math.abs(dx) >= Math.abs(dy)
                            ? [[Math.round(b.x * 2) / 2, Math.round(a.y * 2) / 2]]
                            : [[Math.round(a.x * 2) / 2, Math.round(b.y * 2) / 2]];
                    };

                    if (fromIdx !== -1 && toIdx === -1) {
                        // st1 ya pertenece a la línea; insertar st2 contiguamente a st1 (nunca al final/terminal)
                        const newStop = {
                            id: Date.now() + 2,
                            station_id: toId,
                            station_code: st2.code,
                            station_name: st2.name,
                            sequence: 0,
                            branch: ln.stops[fromIdx]?.branch || "main",
                            segment_infrastructure: st2.infrastructure_type || "subterraneo",
                            segment_status: st2.operational_status || "operational",
                            depth_meters: st2.depth_meters || 0,
                            waypoints: []
                        };

                        if (fromIdx === ln.stops.length - 1) {
                            ln.stops[fromIdx].waypoints = computeOrthoWps(st1, st2);
                            ln.stops.push(newStop);
                        } else if (fromIdx === 0) {
                            newStop.waypoints = computeOrthoWps(st2, st1);
                            ln.stops.unshift(newStop);
                        } else {
                            const prevSt = NetworkStore.stationsById.get(ln.stops[fromIdx - 1]?.station_id) || st1;
                            const nextSt = NetworkStore.stationsById.get(ln.stops[fromIdx + 1]?.station_id) || st1;
                            const detourBefore = Math.hypot(st2.x - prevSt.x, st2.y - prevSt.y) + Math.hypot(st1.x - st2.x, st1.y - st2.y) - Math.hypot(prevSt.x - st1.x, prevSt.y - st1.y);
                            const detourAfter = Math.hypot(st2.x - nextSt.x, st2.y - nextSt.y) + Math.hypot(st1.x - st2.x, st1.y - st2.y) - Math.hypot(nextSt.x - st1.x, nextSt.y - st1.y);
                            if (detourBefore < detourAfter) {
                                ln.stops[fromIdx - 1].waypoints = computeOrthoWps(prevSt, st2);
                                newStop.waypoints = computeOrthoWps(st2, st1);
                                ln.stops.splice(fromIdx, 0, newStop);
                            } else {
                                ln.stops[fromIdx].waypoints = computeOrthoWps(st1, st2);
                                newStop.waypoints = computeOrthoWps(st2, nextSt);
                                ln.stops.splice(fromIdx + 1, 0, newStop);
                            }
                        }
                    } else if (fromIdx === -1 && toIdx !== -1) {
                        // st2 ya pertenece a la línea; insertar st1 contiguamente a st2
                        const newStop = {
                            id: Date.now() + 1,
                            station_id: fromId,
                            station_code: st1.code,
                            station_name: st1.name,
                            sequence: 0,
                            branch: ln.stops[toIdx]?.branch || "main",
                            segment_infrastructure: st1.infrastructure_type || "subterraneo",
                            segment_status: st1.operational_status || "operational",
                            depth_meters: st1.depth_meters || 0,
                            waypoints: []
                        };

                        if (toIdx === ln.stops.length - 1) {
                            ln.stops[toIdx].waypoints = computeOrthoWps(st2, st1);
                            ln.stops.push(newStop);
                        } else if (toIdx === 0) {
                            newStop.waypoints = computeOrthoWps(st1, st2);
                            ln.stops.unshift(newStop);
                        } else {
                            const prevSt = NetworkStore.stationsById.get(ln.stops[toIdx - 1]?.station_id) || st2;
                            const nextSt = NetworkStore.stationsById.get(ln.stops[toIdx + 1]?.station_id) || st2;
                            const detourBefore = Math.hypot(st1.x - prevSt.x, st1.y - prevSt.y) + Math.hypot(st2.x - st1.x, st2.y - st1.y) - Math.hypot(prevSt.x - st2.x, prevSt.y - st2.y);
                            const detourAfter = Math.hypot(st1.x - nextSt.x, st1.y - nextSt.y) + Math.hypot(st2.x - st1.x, st2.y - st1.y) - Math.hypot(nextSt.x - st2.x, nextSt.y - st2.y);
                            if (detourBefore < detourAfter) {
                                ln.stops[toIdx - 1].waypoints = computeOrthoWps(prevSt, st1);
                                newStop.waypoints = computeOrthoWps(st1, st2);
                                ln.stops.splice(toIdx, 0, newStop);
                            } else {
                                ln.stops[toIdx].waypoints = computeOrthoWps(st2, st1);
                                newStop.waypoints = computeOrthoWps(st1, nextSt);
                                ln.stops.splice(toIdx + 1, 0, newStop);
                            }
                        }
                    } else if (fromIdx === -1 && toIdx === -1) {
                        // Ninguna estación está en la línea: agregar ambas en orden contiguo
                        const s1Obj = {
                            id: Date.now() + 1,
                            station_id: fromId,
                            station_code: st1.code,
                            station_name: st1.name,
                            sequence: 0,
                            branch: "main",
                            waypoints: computeOrthoWps(st1, st2)
                        };
                        const s2Obj = {
                            id: Date.now() + 2,
                            station_id: toId,
                            station_code: st2.code,
                            station_name: st2.name,
                            sequence: 1,
                            branch: "main",
                            waypoints: []
                        };
                        ln.stops.push(s1Obj, s2Obj);
                    } else {
                        // Ambas ya estaban en la línea; si no son contiguas, reubicar toId junto a fromId
                        if (Math.abs(fromIdx - toIdx) > 1) {
                            const [moved] = ln.stops.splice(toIdx, 1);
                            const newFromIdx = ln.stops.findIndex(s => s.station_id === fromId);
                            ln.stops.splice(newFromIdx + 1, 0, moved);
                            ln.stops[newFromIdx].waypoints = computeOrthoWps(st1, st2);
                        } else {
                            const minIdx = Math.min(fromIdx, toIdx);
                            const maxIdx = Math.max(fromIdx, toIdx);
                            const sA = NetworkStore.stationsById.get(ln.stops[minIdx].station_id);
                            const sB = NetworkStore.stationsById.get(ln.stops[maxIdx].station_id);
                            if (sA && sB) {
                                ln.stops[minIdx].waypoints = computeOrthoWps(sA, sB);
                            }
                        }
                    }

                    const branchCounters = {};
                    ln.stops.forEach(s => {
                        const b = s.branch || "main";
                        s.sequence = branchCounters[b] || 0;
                        branchCounters[b] = s.sequence + 1;
                    });
                    if (useCustomBranch && ln.custom_geometry?.brt_branches?.[reqBranch]) {
                        const branchStops = ln.stops.filter(s => (s.branch || "main") === reqBranch);
                        if (branchStops.length > 0) {
                            ln.custom_geometry.brt_branches[reqBranch].terminal_station_id = branchStops[branchStops.length - 1].station_id;
                        }
                    }
                    ln.declared_stations_count = ln.stops.length;
                    ln.is_custom_modified = true;

                    if (!st1.lines.includes(lineCode)) st1.lines.push(lineCode);
                    if (!st2.lines.includes(lineCode)) st2.lines.push(lineCode);
                    st1.is_transfer = st1.lines.length > 1;
                    st2.is_transfer = st2.lines.length > 1;

                    if (updateStorage) {
                        this.mergeLineEdit(edits, lineCode, {
                            stops: ln.stops,
                            declared_stations_count: ln.declared_stations_count,
                            custom_geometry: ln.custom_geometry
                        });
                        if (!edits.stations) edits.stations = {};
                        if (!edits.stations[fromId]) edits.stations[fromId] = {};
                        Object.assign(edits.stations[fromId], {
                            name: st1.name,
                            lines: st1.lines,
                            is_transfer: st1.is_transfer,
                            terminal_lines: st1.terminal_lines,
                            is_terminal: st1.is_terminal,
                            is_custom_modified: true
                        });
                        if (st1.custom_color) edits.stations[fromId].custom_color = st1.custom_color;
                        if (Array.isArray(st1.icon_tags)) edits.stations[fromId].icon_tags = st1.icon_tags;
                        const cr1 = (edits.createdStations || []).find(s => s.id === fromId || s.code === st1.code);
                        if (cr1) {
                            cr1.name = st1.name;
                            cr1.lines = st1.lines;
                            cr1.is_transfer = st1.is_transfer;
                        }

                        if (!edits.stations[toId]) edits.stations[toId] = {};
                        Object.assign(edits.stations[toId], {
                            name: st2.name,
                            lines: st2.lines,
                            is_transfer: st2.is_transfer,
                            terminal_lines: st2.terminal_lines,
                            is_terminal: st2.is_terminal,
                            is_custom_modified: true
                        });
                        if (st2.custom_color) edits.stations[toId].custom_color = st2.custom_color;
                        if (Array.isArray(st2.icon_tags)) edits.stations[toId].icon_tags = st2.icon_tags;
                        const cr2 = (edits.createdStations || []).find(s => s.id === toId || s.code === st2.code);
                        if (cr2) {
                            cr2.name = st2.name;
                            cr2.lines = st2.lines;
                            cr2.is_transfer = st2.is_transfer;
                        }

                        this.saveStoredEdits(edits);
                    }
                    return { ok: true, server: false, line_code: lineCode, total_stops: ln.stops.length };
                }
            }

            // J0) Proyectar línea circular estilo Metro de Moscú preservando orden de paradas y rectitud interior 0°/45°/90°
            if (endpoint.includes("/lines/") && endpoint.includes("/circularize/")) {
                const match = endpoint.match(/\/lines\/([^\/]+)\/circularize\//);
                const lineCode = match ? decodeURIComponent(match[1]) : payload?.code;
                const ln = NetworkStore.linesByCode.get(lineCode);
                if (!ln) return { ok: false, error: `Línea ${lineCode} no encontrada` };

                const mainStops = (ln.stops || [])
                    .filter(s => (s.branch || "main") === "main")
                    .sort((a, b) => Number(a.sequence) - Number(b.sequence));
                if (mainStops.length < 4) {
                    return { ok: false, error: `La Línea ${lineCode} requiere al menos 4 paradas para circularizarse.` };
                }

                const origRingCoords = [];
                const ringIdsOrdered = [];
                const validRingStops = [];
                for (const sp of mainStops) {
                    const sid = normStationId(sp.station_id);
                    const st = NetworkStore.stationsById.get(sid) || sp;
                    const sx = Number(st?.x), sy = Number(st?.y);
                    if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
                    origRingCoords.push([sx, sy]);
                    ringIdsOrdered.push(sid);
                    validRingStops.push(sp);
                }
                if (origRingCoords.length < 4) {
                    return { ok: false, error: `La Línea ${lineCode} requiere al menos 4 paradas válidas para circularizarse.` };
                }
                const ringStationIds = new Set(ringIdsOrdered);

                const isLineA = String(lineCode).trim().toUpperCase() === "A";
                const fit = fitCircleKasa(origRingCoords);
                const nearDefaultOrigin = Math.hypot(fit.cx - 2120.0, fit.cy - 1860.0) <= 120.0;
                const hasExplicitCenter = Array.isArray(payload?.center) && payload.center.length >= 2;
                const cx = hasExplicitCenter
                    ? Number(payload.center[0])
                    : (isLineA && nearDefaultOrigin ? 2120.0 : Math.round(fit.cx * 10) / 10);
                const cy = hasExplicitCenter
                    ? Number(payload.center[1])
                    : (isLineA && nearDefaultOrigin ? 1860.0 : Math.round(fit.cy * 10) / 10);

                const morphNeighbors = payload?.morph_neighbors !== false;
                const adaptBranches = payload?.adapt_branches !== false;
                const rectifyInterior = payload?.rectify_interior !== false;
                const expandRing = payload?.expand_ring !== false;

                const coordsById = new Map();
                for (const st of NetworkStore.stations) {
                    const sid = normStationId(st.id);
                    const sx = Number(st.x), sy = Number(st.y);
                    if (Number.isFinite(sx) && Number.isFinite(sy)) {
                        coordsById.set(sid, [sx, sy]);
                    }
                }
                validRingStops.forEach((sp, idx) => {
                    const sid = ringIdsOrdered[idx];
                    if (!coordsById.has(sid)) coordsById.set(sid, origRingCoords[idx]);
                });

                const lineChains = [];
                const allSegments = [];
                let adaptedBranchesCount = 0;
                for (const otherLn of NetworkStore.lines) {
                    const branchesMap = new Map();
                    for (const sp of (otherLn.stops || [])) {
                        const sid = normStationId(sp.station_id);
                        if (!coordsById.has(sid)) {
                            const spx = Number(sp.x), spy = Number(sp.y);
                            if (Number.isFinite(spx) && Number.isFinite(spy)) {
                                coordsById.set(sid, [spx, spy]);
                            }
                        }
                        const bKey = sp.branch || "main";
                        if (!branchesMap.has(bKey)) branchesMap.set(bKey, []);
                        branchesMap.get(bKey).push(sp);
                    }
                    for (const [bKey, chain] of branchesMap.entries()) {
                        chain.sort((a, b) => Number(a.sequence) - Number(b.sequence));
                        lineChains.push({ line: otherLn, branch: bKey, chain });
                        if (otherLn.code === lineCode && bKey === "main") continue;
                        if (chain.some(s => ringStationIds.has(normStationId(s.station_id)))) adaptedBranchesCount++;
                        for (let i = 0; i < chain.length - 1; i++) {
                            const s1 = chain[i], s2 = chain[i + 1];
                            const uId = normStationId(s1.station_id);
                            const vId = normStationId(s2.station_id);
                            if (!coordsById.has(uId) || !coordsById.has(vId)) continue;
                            allSegments.push({
                                segKey: `${otherLn.code}|${bKey}|${i}`,
                                uId,
                                vId,
                                wps: sanitizeWaypoints(s1.waypoints)
                            });
                        }
                    }
                }

                const interiorIds = new Set();
                const exteriorIds = new Set();
                for (const [stId, pt] of coordsById.entries()) {
                    if (ringStationIds.has(stId)) continue;
                    if (pointInPolygon(pt[0], pt[1], origRingCoords)) {
                        interiorIds.add(stId);
                    } else {
                        exteriorIds.add(stId);
                    }
                }

                // Detectar y rectificar distorsión interior previa sin tocar redes limpias
                let hasDistortion = false;
                for (const seg of allSegments) {
                    if (!interiorIds.has(seg.uId) || !interiorIds.has(seg.vId)) continue;
                    const pU = coordsById.get(seg.uId), pV = coordsById.get(seg.vId);
                    if (!pU || !pV) continue;
                    const pts = [pU, ...seg.wps, pV];
                    for (let i = 0; i < pts.length - 1; i++) {
                        const dx = pts[i + 1][0] - pts[i][0], dy = pts[i + 1][1] - pts[i][1];
                        if (Math.hypot(dx, dy) >= 2.0 && octilinearDeviationDeg(dx, dy) > 0.6) {
                            hasDistortion = true;
                            break;
                        }
                    }
                    if (hasDistortion) break;
                }

                let rectWps = new Map();
                let rectifiedInteriorCount = 0;
                if (morphNeighbors && rectifyInterior && hasDistortion) {
                    const rectRes = rectifyInteriorOctilinear(interiorIds, coordsById, allSegments, cx, cy, fit.R);
                    rectWps = rectRes.rectWps;
                    rectifiedInteriorCount = rectRes.rectCoords.size;
                    for (const [iid, nxy] of rectRes.rectCoords.entries()) {
                        coordsById.set(iid, nxy);
                    }
                    for (const seg of allSegments) {
                        if (rectWps.has(seg.segKey)) seg.wps = rectWps.get(seg.segKey);
                    }
                }

                // Calcular radio máximo interior y dimensionar círculo amplio con holgura
                let maxInR = 0.0;
                for (const iid of interiorIds) {
                    const p = coordsById.get(iid);
                    if (!p) continue;
                    maxInR = Math.max(maxInR, Math.hypot(p[0] - cx, p[1] - cy));
                }
                for (const seg of allSegments) {
                    if (interiorIds.has(seg.uId) && interiorIds.has(seg.vId)) {
                        for (const wp of seg.wps) {
                            maxInR = Math.max(maxInR, Math.hypot(wp[0] - cx, wp[1] - cy));
                        }
                    }
                }

                const minCircR = (origRingCoords.length * 28.0) / (Math.PI * 2);
                let radius;
                if (payload?.target_radius != null) {
                    radius = Number(payload.target_radius);
                } else if (isLineA && !hasExplicitCenter && nearDefaultOrigin && maxInR <= 1280.0 - 60.0) {
                    radius = 1280.0;
                } else {
                    const baseR = fit.R * (expandRing ? 1.16 : 1.0);
                    const paddedInR = interiorIds.size > 0 ? maxInR + Math.max(110.0, fit.R * 0.10) : 0.0;
                    radius = Math.max(120.0, Math.round(baseR * 10) / 10, Math.round(paddedInR * 10) / 10, Math.round(minCircR * 10) / 10);
                }

                // Si target_radius explícito es menor que el interior, aplicar solo escala uniforme de similitud (0% deformación)
                let interiorScale = 1.0;
                if (morphNeighbors && payload?.target_radius != null && interiorIds.size > 0 && maxInR > radius - 20.0 && maxInR > 1.0) {
                    interiorScale = (radius - 32.0) / maxInR;
                    for (const iid of interiorIds) {
                        const [ix, iy] = coordsById.get(iid);
                        coordsById.set(iid, [
                            Math.round((cx + (ix - cx) * interiorScale) * 10) / 10,
                            Math.round((cy + (iy - cy) * interiorScale) * 10) / 10
                        ]);
                    }
                    for (const seg of allSegments) {
                        if (interiorIds.has(seg.uId) && interiorIds.has(seg.vId) && seg.wps.length > 0) {
                            seg.wps = seg.wps.map(wp => [
                                Math.round((cx + (wp[0] - cx) * interiorScale) * 10) / 10,
                                Math.round((cy + (wp[1] - cy) * interiorScale) * 10) / 10
                            ]);
                        }
                    }
                }

                // Alineación cardinal suave (±6°) + PAVA circular preservando orden
                const ringIdxById = new Map();
                ringIdsOrdered.forEach((rid, idx) => ringIdxById.set(rid, idx));
                const approaches = new Map();
                for (const seg of allSegments) {
                    let rIdx = -1, pAdj = null;
                    if (ringIdxById.has(seg.uId) && interiorIds.has(seg.vId)) {
                        rIdx = ringIdxById.get(seg.uId);
                        pAdj = seg.wps.length > 0 ? seg.wps[0] : coordsById.get(seg.vId);
                    } else if (ringIdxById.has(seg.vId) && interiorIds.has(seg.uId)) {
                        rIdx = ringIdxById.get(seg.vId);
                        pAdj = seg.wps.length > 0 ? seg.wps[seg.wps.length - 1] : coordsById.get(seg.uId);
                    }
                    if (rIdx < 0 || !pAdj) continue;
                    const [ox, oy] = origRingCoords[rIdx];
                    const dx = ox - pAdj[0], dy = oy - pAdj[1];
                    if (Math.hypot(dx, dy) < 2.0) continue;
                    if (Math.abs(dy) <= Math.abs(dx) * TAN_22_5 && Math.abs(pAdj[1] - cy) < 0.94 * radius) {
                        if (!approaches.has(rIdx)) approaches.set(rIdx, []);
                        approaches.get(rIdx).push(["H", pAdj[1]]);
                    } else if (Math.abs(dx) <= Math.abs(dy) * TAN_22_5 && Math.abs(pAdj[0] - cx) < 0.94 * radius) {
                        if (!approaches.has(rIdx)) approaches.set(rIdx, []);
                        approaches.get(rIdx).push(["V", pAdj[0]]);
                    }
                }

                const n = origRingCoords.length;
                const twoPi = Math.PI * 2;
                const rawAngles = origRingCoords.map(([x, y]) => Math.atan2(y - cy, x - cx));
                const targetAngles = [...rawAngles];
                const maxAngShift = (6.0 * Math.PI) / 180.0;
                for (const [rIdx, items] of approaches.entries()) {
                    if (items.length !== 1) continue;
                    const [axis, coordVal] = items[0];
                    const [ox, oy] = origRingCoords[rIdx];
                    let thCand;
                    if (axis === "H") {
                        const dyc = coordVal - cy;
                        const dxc = Math.sqrt(Math.max(0.0, radius * radius - dyc * dyc));
                        const xCand = cx + (ox >= cx ? dxc : -dxc);
                        thCand = Math.atan2(dyc, xCand - cx);
                    } else {
                        const dxc = coordVal - cx;
                        const dyc = Math.sqrt(Math.max(0.0, radius * radius - dxc * dxc));
                        const yCand = cy + (oy >= cy ? dyc : -dyc);
                        thCand = Math.atan2(yCand - cy, dxc);
                    }
                    const diff = Math.abs((((thCand - rawAngles[rIdx] + Math.PI) % twoPi + twoPi) % twoPi) - Math.PI);
                    if (diff <= maxAngShift) targetAngles[rIdx] = thCand;
                }

                let area2 = 0;
                for (let i = 0; i < n; i++) {
                    const x1 = origRingCoords[i][0] - cx, y1 = origRingCoords[i][1] - cy;
                    const x2 = origRingCoords[(i + 1) % n][0] - cx, y2 = origRingCoords[(i + 1) % n][1] - cy;
                    area2 += (x1 * y2) - (x2 * y1);
                }
                const winding = area2 >= 0 ? 1 : -1;

                let u = [0.0];
                const stepDeltas = [];
                for (let i = 1; i < n; i++) {
                    const d = ((((targetAngles[i] - targetAngles[i - 1] + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
                    const step = d * winding;
                    stepDeltas.push(step);
                    u.push(u[u.length - 1] + step);
                }
                const dClose = ((((targetAngles[0] - targetAngles[n - 1] + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
                const closeStep = dClose * winding;
                stepDeltas.push(closeStep);
                const totalTurn = u[u.length - 1] + closeStep;

                const maxStep = Math.PI / 3;
                const alreadyMonotonic = stepDeltas.every(d => d > 0.001 && d < maxStep) && Math.abs(totalTurn - twoPi) < 0.08;

                let ringAngles = targetAngles;
                if (!alreadyMonotonic) {
                    if (Math.abs(totalTurn - twoPi) > 0.6) {
                        const segLens = [];
                        let totalLen = 0;
                        for (let i = 0; i < n; i++) {
                            const seg = Math.max(1, Math.hypot(
                                origRingCoords[(i + 1) % n][0] - origRingCoords[i][0],
                                origRingCoords[(i + 1) % n][1] - origRingCoords[i][1]
                            ));
                            segLens.push(seg);
                            totalLen += seg;
                        }
                        u = [0.0];
                        let acc = 0;
                        for (let i = 0; i < n - 1; i++) {
                            acc += segLens[i];
                            u.push(twoPi * (acc / totalLen));
                        }
                    }
                    const minGap = Math.min((twoPi / n) * 0.35, 0.04);
                    const z = u.map((val, idx) => val - idx * minGap);
                    const blocks = [];
                    for (const val of z) {
                        blocks.push([val, 1]);
                        while (blocks.length >= 2) {
                            const b1 = blocks[blocks.length - 2];
                            const b2 = blocks[blocks.length - 1];
                            if ((b1[0] / b1[1]) > (b2[0] / b2[1])) {
                                blocks.pop();
                                b1[0] += b2[0];
                                b1[1] += b2[1];
                            } else {
                                break;
                            }
                        }
                    }
                    const zIso = [];
                    for (const [s, c] of blocks) {
                        const avg = s / c;
                        for (let k = 0; k < c; k++) zIso.push(avg);
                    }
                    let uMon = zIso.map((val, idx) => val + idx * minGap);
                    const maxSpan = twoPi - minGap;
                    const span = uMon[n - 1] - uMon[0];
                    if (span > maxSpan) {
                        const floorStep = minGap * 0.85;
                        const diffs = [], slacks = [];
                        let totalSlack = 0;
                        for (let i = 0; i < n - 1; i++) {
                            const d = uMon[i + 1] - uMon[i];
                            const sl = Math.max(0, d - floorStep);
                            diffs.push(d);
                            slacks.push(sl);
                            totalSlack += sl;
                        }
                        const excess = span - maxSpan;
                        if (totalSlack >= excess && totalSlack > 1e-9) {
                            const scale = (totalSlack - excess) / totalSlack;
                            const uScaled = [uMon[0]];
                            for (let i = 0; i < n - 1; i++) {
                                const step = diffs[i] > floorStep ? floorStep + slacks[i] * scale : diffs[i];
                                uScaled.push(uScaled[uScaled.length - 1] + step);
                            }
                            uMon = uScaled;
                        } else {
                            uMon = Array.from({ length: n }, (_, i) => uMon[0] + maxSpan * (i / Math.max(1, n - 1)));
                        }
                    }
                    const offset = u.reduce((acc, val, i) => acc + (val - uMon[i]), 0) / n;
                    ringAngles = uMon.map(val => targetAngles[0] + winding * (val + offset));
                }

                const newCoordsById = new Map(coordsById);
                const ringDispById = new Map();
                ringIdsOrdered.forEach((rid, idx) => {
                    const th = ringAngles[idx];
                    const [ox, oy] = origRingCoords[idx];
                    const nx = Math.round((cx + radius * Math.cos(th)) * 10) / 10;
                    const ny = Math.round((cy + radius * Math.sin(th)) * 10) / 10;
                    newCoordsById.set(rid, [nx, ny]);
                    ringDispById.set(rid, [nx - ox, ny - oy]);
                });

                // Traslación rígida por componente conectado para estaciones exteriores
                const extShifts = new Map();
                if (morphNeighbors && exteriorIds.size > 0) {
                    const adjExt = new Map();
                    const ringLinks = new Map();
                    for (const seg of allSegments) {
                        if (exteriorIds.has(seg.uId) && exteriorIds.has(seg.vId)) {
                            if (!adjExt.has(seg.uId)) adjExt.set(seg.uId, new Set());
                            if (!adjExt.has(seg.vId)) adjExt.set(seg.vId, new Set());
                            adjExt.get(seg.uId).add(seg.vId);
                            adjExt.get(seg.vId).add(seg.uId);
                        } else if (exteriorIds.has(seg.uId) && ringStationIds.has(seg.vId)) {
                            if (!ringLinks.has(seg.uId)) ringLinks.set(seg.uId, []);
                            ringLinks.get(seg.uId).push(seg.vId);
                        } else if (exteriorIds.has(seg.vId) && ringStationIds.has(seg.uId)) {
                            if (!ringLinks.has(seg.vId)) ringLinks.set(seg.vId, []);
                            ringLinks.get(seg.vId).push(seg.uId);
                        }
                    }
                    const visited = new Set();
                    const minReqR = radius + 55.0;
                    for (const seedId of exteriorIds) {
                        if (visited.has(seedId)) continue;
                        const compNodes = [];
                        const q = [seedId];
                        visited.add(seedId);
                        while (q.length > 0) {
                            const curr = q.shift();
                            compNodes.push(curr);
                            for (const nxt of (adjExt.get(curr) || [])) {
                                if (!visited.has(nxt)) {
                                    visited.add(nxt);
                                    q.push(nxt);
                                }
                            }
                        }
                        const connRings = [];
                        for (const nid of compNodes) {
                            for (const rid of (ringLinks.get(nid) || [])) {
                                if (ringDispById.has(rid)) connRings.push(rid);
                            }
                        }
                        let dxC = 0.0, dyC = 0.0;
                        if (connRings.length > 0) {
                            for (const rid of connRings) {
                                const [rdx, rdy] = ringDispById.get(rid);
                                dxC += rdx;
                                dyC += rdy;
                            }
                            dxC /= connRings.length;
                            dyC /= connRings.length;
                        }
                        let gx = 0, gy = 0, gCnt = 0;
                        for (const nid of compNodes) {
                            const pt = coordsById.get(nid);
                            if (!pt) continue;
                            gx += pt[0] + dxC;
                            gy += pt[1] + dyC;
                            gCnt++;
                        }
                        if (gCnt === 0) continue;
                        gx /= gCnt;
                        gy /= gCnt;
                        let gvx = gx - cx, gvy = gy - cy;
                        let gNorm = Math.hypot(gvx, gvy);
                        if (gNorm < 1e-6) {
                            let bestPt = null, bestR = -1;
                            for (const nid of compNodes) {
                                const pt = coordsById.get(nid);
                                if (!pt) continue;
                                const r = Math.hypot(pt[0] - cx, pt[1] - cy);
                                if (r > bestR) { bestR = r; bestPt = pt; }
                            }
                            if (bestPt) {
                                gvx = bestPt[0] - cx;
                                gvy = bestPt[1] - cy;
                            }
                            gNorm = Math.max(1.0, Math.hypot(gvx, gvy));
                        }
                        const rux = gvx / gNorm, ruy = gvy / gNorm;
                        let extra = 0.0;
                        for (const nid of compNodes) {
                            const pt = coordsById.get(nid);
                            if (!pt) continue;
                            const px = pt[0] + dxC - cx, py = pt[1] + dyC - cy;
                            if (Math.hypot(px, py) < minReqR) {
                                const b = px * rux + py * ruy;
                                const cVal = (px * px + py * py) - (minReqR * minReqR);
                                const disc = Math.max(0.0, b * b - cVal);
                                const tNeed = -b + Math.sqrt(disc);
                                if (tNeed > extra) extra = tNeed;
                            }
                        }
                        const finalShift = [Math.round((dxC + extra * rux) * 10) / 10, Math.round((dyC + extra * ruy) * 10) / 10];
                        for (const nid of compNodes) {
                            const pt = coordsById.get(nid);
                            if (!pt) continue;
                            extShifts.set(nid, finalShift);
                            newCoordsById.set(nid, [Math.round((pt[0] + finalShift[0]) * 10) / 10, Math.round((pt[1] + finalShift[1]) * 10) / 10]);
                        }
                    }
                }

                const kmPerDegLat = (Math.PI / 180.0) * 6371.0088;
                const kmPerDegLon = kmPerDegLat * Math.cos(19.420000 * Math.PI / 180.0);
                let movedCount = 0;
                const oldCoordsSnapshot = new Map();

                for (const st of NetworkStore.stations) {
                    const stId = normStationId(st.id);
                    const oldX = Number(st.x), oldY = Number(st.y);
                    oldCoordsSnapshot.set(stId, [oldX, oldY]);
                    const nextCoords = newCoordsById.get(stId);
                    if (!nextCoords) continue;
                    const [nx, ny] = nextCoords;
                    if (Math.abs(nx - oldX) >= 0.05 || Math.abs(ny - oldY) >= 0.05) {
                        st.x = nx;
                        st.y = ny;
                        st.lat = Math.round((19.420000 + ((1860.0 - ny) / 54.0) / kmPerDegLat) * 1e6) / 1e6;
                        st.lng = Math.round((-99.140000 + ((nx - 2120.0) / 54.0) / kmPerDegLon) * 1e6) / 1e6;
                        st.is_custom_modified = true;
                        movedCount++;
                        if (updateStorage) {
                            edits.stations[st.id] = Object.assign(edits.stations[st.id] || {}, {
                                x: st.x, y: st.y, lat: st.lat, lng: st.lng, is_custom_modified: true
                            });
                        }
                    }
                }

                for (const { line: otherLn, branch: bKey, chain } of lineChains) {
                    let wpsChanged = false;
                    for (let i = 0; i < chain.length; i++) {
                        const sp = chain[i];
                        const spId = normStationId(sp.station_id);
                        const st = NetworkStore.stationsById.get(spId) || NetworkStore.stationsById.get(sp.station_id);
                        if (st) {
                            sp.x = st.x;
                            sp.y = st.y;
                            sp.lat = st.lat;
                            sp.lng = st.lng;
                        }
                        if (otherLn.code === lineCode && bKey === "main") {
                            if (Array.isArray(sp.waypoints) && sp.waypoints.length > 0) {
                                sp.waypoints = [];
                                wpsChanged = true;
                            }
                            continue;
                        }
                        if (i + 1 >= chain.length) continue;
                        const nextSp = chain[i + 1];
                        const uId = spId;
                        const vId = normStationId(nextSp.station_id);
                        const segKey = `${otherLn.code}|${bKey}|${i}`;
                        let newWps = sanitizeWaypoints(sp.waypoints);

                        if (interiorIds.has(uId) && interiorIds.has(vId)) {
                            if (rectWps.has(segKey)) {
                                newWps = rectWps.get(segKey);
                            } else if (interiorScale !== 1.0 && newWps.length > 0) {
                                newWps = newWps.map(wp => [
                                    Math.round((cx + (wp[0] - cx) * interiorScale) * 10) / 10,
                                    Math.round((cy + (wp[1] - cy) * interiorScale) * 10) / 10
                                ]);
                            }
                        } else if (morphNeighbors && exteriorIds.has(uId) && exteriorIds.has(vId)) {
                            const sh = extShifts.get(uId) || [0, 0];
                            if ((Math.abs(sh[0]) > 0.05 || Math.abs(sh[1]) > 0.05) && newWps.length > 0) {
                                newWps = newWps.map(wp => [
                                    Math.round((wp[0] + sh[0]) * 10) / 10,
                                    Math.round((wp[1] + sh[1]) * 10) / 10
                                ]);
                            }
                        } else if (morphNeighbors && adaptBranches && (ringStationIds.has(uId) !== ringStationIds.has(vId)) && newCoordsById.has(uId) && newCoordsById.has(vId)) {
                            const otherId = ringStationIds.has(uId) ? vId : uId;
                            const ringId = ringStationIds.has(uId) ? uId : vId;
                            const keepIn = interiorIds.has(otherId);
                            if (keepIn) {
                                const wpsBase = computeOctilinearConnectorWaypoints(
                                    newCoordsById.get(otherId), newCoordsById.get(ringId), cx, cy, radius, true
                                );
                                newWps = ringStationIds.has(uId) ? [...wpsBase].reverse() : wpsBase;
                            } else {
                                const wpsBase = computeOctilinearConnectorWaypoints(
                                    newCoordsById.get(ringId), newCoordsById.get(otherId), cx, cy, radius, false
                                );
                                newWps = ringStationIds.has(uId) ? wpsBase : [...wpsBase].reverse();
                            }
                        }

                        if (JSON.stringify(newWps) !== JSON.stringify(sp.waypoints || [])) {
                            sp.waypoints = newWps;
                            wpsChanged = true;
                        }
                    }
                    if (updateStorage && wpsChanged && otherLn.code !== lineCode) {
                        this.mergeLineEdit(edits, otherLn.code, {
                            stops: otherLn.stops.map(s => ({ ...s }))
                        });
                    }
                }

                if (morphNeighbors && Array.isArray(NetworkStore.transferCorridors) && NetworkStore.transferCorridors.length > 0) {
                    let corrChanged = false;
                    for (const corr of NetworkStore.transferCorridors) {
                        const s1Id = normStationId(corr.from_station_id || corr.station1_id || corr.fromStationId);
                        const s2Id = normStationId(corr.to_station_id || corr.station2_id || corr.toStationId);
                        if (!newCoordsById.has(s1Id) || !newCoordsById.has(s2Id)) continue;
                        const p1 = newCoordsById.get(s1Id), p2 = newCoordsById.get(s2Id);
                        const o1 = oldCoordsSnapshot.get(s1Id), o2 = oldCoordsSnapshot.get(s2Id);
                        const m1 = o1 && Math.hypot(p1[0] - o1[0], p1[1] - o1[1]) > 0.1;
                        const m2 = o2 && Math.hypot(p2[0] - o2[0], p2[1] - o2[1]) > 0.1;
                        const cleanCorrWps = sanitizeWaypoints(corr.waypoints);
                        if (exteriorIds.has(s1Id) && exteriorIds.has(s2Id) && cleanCorrWps.length > 0) {
                            const sh1 = extShifts.get(s1Id) || [0, 0], sh2 = extShifts.get(s2Id) || [0, 0];
                            if (sh1[0] === sh2[0] && sh1[1] === sh2[1] && (Math.abs(sh1[0]) > 0.05 || Math.abs(sh1[1]) > 0.05)) {
                                corr.waypoints = cleanCorrWps.map(wp => [Math.round((wp[0] + sh1[0]) * 10) / 10, Math.round((wp[1] + sh1[1]) * 10) / 10]);
                                corrChanged = true;
                            }
                        } else if (m1 || m2 || cleanCorrWps.length > 0) {
                            const keepIn = interiorIds.has(s1Id) || interiorIds.has(s2Id);
                            let nw = computeOctilinearConnectorWaypoints(p1, p2, cx, cy, radius, keepIn);
                            if (nw.length === 0 && cleanCorrWps.length > 0) {
                                nw = [[Math.round(((p1[0] + p2[0]) * 0.5) * 10) / 10, Math.round(((p1[1] + p2[1]) * 0.5) * 10) / 10]];
                            }
                            if (JSON.stringify(nw) !== JSON.stringify(corr.waypoints || [])) {
                                corr.waypoints = nw;
                                corrChanged = true;
                            }
                        }
                    }
                    if (updateStorage && corrChanged) {
                        edits.transferCorridors = NetworkStore.transferCorridors.map(c => ({ ...c }));
                    }
                }

                ln.is_circular = true;
                ln.is_custom_modified = true;
                if (updateStorage) {
                    this.mergeLineEdit(edits, lineCode, { is_circular: true });
                    edits.lines[lineCode] = Object.assign(edits.lines[lineCode] || {}, {
                        stops: ln.stops.map(s => ({ ...s }))
                    });
                    this.saveStoredEdits(edits);
                }

                return {
                    ok: true,
                    server: false,
                    line_code: lineCode,
                    stops_count: mainStops.length,
                    center: [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10],
                    radius: Math.round(radius * 10) / 10,
                    moved_stations_count: movedCount,
                    adapted_branches_count: adaptedBranchesCount,
                    rectified_interior_count: rectifiedInteriorCount,
                    order_preserved: true
                };
            }

            // J) Actualizar propiedades de línea
            if (endpoint.includes("/lines/") && endpoint.includes("/update/")) {
                const match = endpoint.match(/\/lines\/([^\/]+)\/update\//);
                const lineCode = match ? decodeURIComponent(match[1]) : payload?.code;
                const ln = NetworkStore.linesByCode.get(lineCode);
                if (ln) {
                    const patch = { ...payload };
                    if (patch.color) {
                        const normColor = normalizeHexColor(patch.color);
                        if (normColor) {
                            patch.color = normColor;
                            if (!patch.text_color) {
                                patch.text_color = getBadgeTextColor(normColor, "#FFFFFF");
                            }
                        }
                    }
                    Object.assign(ln, patch);
                    ln.is_custom_modified = true;
                    if (updateStorage) {
                        this.mergeLineEdit(edits, lineCode, patch);
                        this.saveStoredEdits(edits);
                    }
                    return { ok: true, server: false, line_code: lineCode, line: ln };
                }
            }

            // K) Guardar capa
            if (endpoint.includes("/editor/save/") || endpoint.includes("/user-edits/save/")) {
                this.saveStoredEdits(edits);
                return {
                    ok: true,
                    server: false,
                    result: {
                        created_stations_count: (edits.createdStations || []).length,
                        created_lines_count: (edits.createdLines || []).length,
                        modified_stations_count: Object.keys(edits.stations || {}).length,
                        route_overrides_count: Object.keys(edits.lines || {}).length
                    }
                };
            }

            // M) Descartar cambios
            if (endpoint.includes("/editor/discard/") || endpoint.includes("/user-edits/discard/") || endpoint.includes("/network/reset/")) {
                this.clearStoredEdits();
                return { ok: true, server: false, discarded: true };
            }

            // N) Pasillos de correspondencia peatonal
            if (endpoint.includes("/corridors")) {
                if (payload?.action === "delete" || endpoint.includes("/delete")) {
                    const corrId = payload?.corridor_id || payload?.id;
                    const st1Id = Number(payload?.station_id || payload?.station_id_1 || payload?.station1_id || payload?.from_station_id || payload?.fromStationId);
                    const st2Id = Number(payload?.station_id_2 || payload?.station2_id || payload?.to_station_id || payload?.toStationId);
                    const targetId = corrId || (st1Id && st2Id ? `corridor-${Math.min(st1Id, st2Id)}-${Math.max(st1Id, st2Id)}` : null);
                    if (targetId) {
                        edits.transferCorridors = (edits.transferCorridors || []).filter(c => c.id !== targetId);
                        NetworkStore.removeTransferCorridor(targetId);
                        if (updateStorage) this.saveStoredEdits(edits);
                        return { ok: true, server: false, deleted: true, corridor_id: targetId };
                    }
                    return { ok: false, error: "Identificador de pasillo no especificado" };
                }

                if (endpoint.includes("/update") || payload?.action === "update") {
                    const snapMode = String(payload?.snap_mode || "octilinear").trim().toLowerCase();
                    const snapFn = (p1, p2) => (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.computeAutoAlignedCorridorWaypoints === "function")
                        ? SchematicMapEngine.computeAutoAlignedCorridorWaypoints(p1, p2, snapMode)
                        : [];
                    const lenFn = (pts) => (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.computePolylineLength === "function")
                        ? SchematicMapEngine.computePolylineLength(pts)
                        : Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1]);

                    if (payload?.align_all) {
                        let updatedCount = 0;
                        if (!edits.transferCorridors) edits.transferCorridors = [];
                        for (const c of (NetworkStore.transferCorridors || [])) {
                            const s1Id = Number(c.station1_id || c.from_station_id || c.fromStationId);
                            const s2Id = Number(c.station2_id || c.to_station_id || c.toStationId);
                            const st1 = NetworkStore.stationsById.get(s1Id);
                            const st2 = NetworkStore.stationsById.get(s2Id);
                            if (!st1 || !st2) continue;
                            const wps = snapFn([st1.x, st1.y], [st2.x, st2.y]);
                            const distPx = lenFn([[st1.x, st1.y], ...wps, [st2.x, st2.y]]);
                            const distM = Math.max(30, Math.round(distPx * 18.5));
                            c.waypoints = wps;
                            c.distance_m = distM;
                            c.distance_meters = distM;
                            c.walking_minutes = Math.max(1, Math.round(distM / 75));
                            if (!c.status) c.status = "operational";
                            edits.transferCorridors = edits.transferCorridors.filter(ec => ec.id !== c.id);
                            edits.transferCorridors.push(c);
                            updatedCount++;
                        }
                        if (updateStorage) this.saveStoredEdits(edits);
                        return { ok: true, server: false, updated_count: updatedCount, transfer_corridors: NetworkStore.transferCorridors };
                    }

                    const corrId = payload?.corridor_id || payload?.id;
                    const st1Id = Number(payload?.station_id || payload?.station_id_1 || payload?.station1_id || payload?.from_station_id || payload?.fromStationId);
                    const st2Id = Number(payload?.station_id_2 || payload?.station2_id || payload?.to_station_id || payload?.toStationId);
                    const targetId = corrId || (st1Id && st2Id ? `corridor-${Math.min(st1Id, st2Id)}-${Math.max(st1Id, st2Id)}` : null);
                    const corr = targetId ? NetworkStore.transferCorridorsById.get(targetId) : null;
                    if (!corr) return { ok: false, error: "Pasillo de correspondencia no encontrado." };

                    if (payload.status !== undefined) {
                        corr.status = String(payload.status).trim() || "operational";
                    } else if (!corr.status) {
                        corr.status = "operational";
                    }

                    const cS1 = NetworkStore.stationsById.get(Number(corr.station1_id || corr.from_station_id || corr.fromStationId));
                    const cS2 = NetworkStore.stationsById.get(Number(corr.station2_id || corr.to_station_id || corr.toStationId));
                    let wpChanged = false;
                    if (payload.snap && cS1 && cS2) {
                        corr.waypoints = snapFn([cS1.x, cS1.y], [cS2.x, cS2.y]);
                        wpChanged = true;
                    } else if (Array.isArray(payload.waypoints)) {
                        corr.waypoints = payload.waypoints;
                        wpChanged = true;
                    }
                    if (wpChanged && cS1 && cS2) {
                        const distPx = lenFn([[cS1.x, cS1.y], ...(corr.waypoints || []), [cS2.x, cS2.y]]);
                        const distM = Math.max(30, Math.round(distPx * 18.5));
                        corr.distance_m = distM;
                        corr.distance_meters = distM;
                        corr.walking_minutes = Math.max(1, Math.round(distM / 75));
                    }

                    NetworkStore.addTransferCorridor(corr);
                    if (updateStorage) {
                        if (!edits.transferCorridors) edits.transferCorridors = [];
                        edits.transferCorridors = edits.transferCorridors.filter(c => c.id !== corr.id);
                        edits.transferCorridors.push(corr);
                        this.saveStoredEdits(edits);
                    }
                    return { ok: true, server: false, corridor: corr };
                }

                // Crear pasillo
                const st1Id = Number(payload.station_id || payload.station_id_1 || payload.station1_id || payload.from_station_id || payload.fromStationId);
                const st2Id = Number(payload.station_id_2 || payload.station2_id || payload.to_station_id || payload.toStationId);
                const st1 = NetworkStore.stationsById.get(st1Id);
                const st2 = NetworkStore.stationsById.get(st2Id);
                if (!st1 || !st2) return { ok: false, error: "Estación(es) no encontrada(s)" };
                if (st1Id === st2Id) return { ok: false, error: "No se puede tender un pasillo consigo misma" };

                const combinedLines = Array.from(new Set([...(st1.lines || []), ...(st2.lines || [])]));
                st1.lines = combinedLines;
                st2.lines = combinedLines;
                st1.is_transfer = combinedLines.length > 1;
                st2.is_transfer = combinedLines.length > 1;
                st1.is_custom_modified = true;
                st2.is_custom_modified = true;

                const snapMode = String(payload.snap_mode || "octilinear").trim().toLowerCase();
                let wps = Array.isArray(payload.waypoints) ? payload.waypoints : [];
                if (wps.length === 0 && payload.snap !== false && typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.computeAutoAlignedCorridorWaypoints === "function") {
                    wps = SchematicMapEngine.computeAutoAlignedCorridorWaypoints([st1.x, st1.y], [st2.x, st2.y], snapMode);
                }
                const distPx = (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.computePolylineLength === "function")
                    ? SchematicMapEngine.computePolylineLength([[st1.x, st1.y], ...wps, [st2.x, st2.y]])
                    : Math.hypot(st1.x - st2.x, st1.y - st2.y);
                const distM = Number(payload.distance_meters || payload.distance_m) || Math.max(30, Math.round(distPx * 18.5));
                const corrId = payload.id || `corridor-${Math.min(st1Id, st2Id)}-${Math.max(st1Id, st2Id)}`;
                const corrObj = {
                    id: corrId,
                    station1_id: st1Id,
                    station2_id: st2Id,
                    from_station_id: st1Id,
                    to_station_id: st2Id,
                    station1_name: st1.name,
                    station2_name: st2.name,
                    distance_m: distM,
                    distance_meters: distM,
                    walking_minutes: Number(payload.walking_minutes) || Math.max(1, Math.round(distM / 75)),
                    status: payload.status || "operational",
                    waypoints: wps
                };

                if (!edits.transferCorridors) edits.transferCorridors = [];
                edits.transferCorridors = edits.transferCorridors.filter(c => c.id !== corrId);
                edits.transferCorridors.push(corrObj);
                NetworkStore.addTransferCorridor(corrObj);

                if (updateStorage) {
                    if (!edits.stations[st1Id]) edits.stations[st1Id] = {};
                    edits.stations[st1Id].lines = st1.lines;
                    edits.stations[st1Id].is_transfer = st1.is_transfer;
                    edits.stations[st1Id].is_custom_modified = true;

                    if (!edits.stations[st2Id]) edits.stations[st2Id] = {};
                    edits.stations[st2Id].lines = st2.lines;
                    edits.stations[st2Id].is_transfer = st2.is_transfer;
                    edits.stations[st2Id].is_custom_modified = true;

                    this.saveStoredEdits(edits);
                }

                return {
                    ok: true,
                    server: false,
                    corridor: corrObj,
                    station_1: st1.name,
                    station_2: st2.name,
                    is_transfer: true,
                    combined_lines: combinedLines
                };
            }

            // O) Alertas en modo autónomo / local (para funcionar en GitHub Pages y modo sin servidor)
            if (endpoint.includes("/alerts/create/")) {
                const mx = NetworkStore.getMexicoNowParts();
                const lineCode = payload?.line_code || null;
                const ln = lineCode ? NetworkStore.linesByCode.get(lineCode) : null;
                const newAlert = {
                    id: `local-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
                    title: payload?.title || "Incidencia operativa PCCO",
                    description: payload?.description || "Regulación de marcha activa.",
                    severity: payload?.severity || "warning",
                    originalSeverity: payload?.severity || "warning",
                    category: payload?.category || "signaling",
                    category_label: RealtimeAlertEngine.CATEGORY_LABELS[payload?.category || "signaling"] || "Operación PCCO",
                    line_id: ln ? ln.id : null,
                    line_code: ln ? ln.code : null,
                    line_color: ln ? ln.color : "#64748b",
                    station_id: payload?.station_id || null,
                    station_name: payload?.station_name || null,
                    speed_factor: Number(payload?.speed_factor ?? 0.75),
                    delay_seconds: Number(payload?.delay_seconds ?? 45),
                    is_active: true,
                    created_at: mx.timeStr,
                    createdAtMs: Date.now(),
                    ttlSec: RealtimeAlertEngine.getDefaultTtlSeconds({
                        severity: payload?.severity || "warning",
                        category: payload?.category || "signaling"
                    }),
                    isRealtimeAuto: false
                };
                NetworkStore.alerts.unshift(newAlert);
                RealtimeAlertEngine.recomputeLineSpeedFactors();
                return { ok: true, server: false, alert_id: newAlert.id, alert: newAlert };
            }

            if (endpoint.includes("/alerts/simulate/")) {
                const simAlert = RealtimeAlertEngine.generateRandomAlert(true);
                return { ok: true, server: false, alert_id: simAlert.id, title: simAlert.title, alert: simAlert };
            }

            if (endpoint.includes("/alerts/") && endpoint.includes("/toggle/")) {
                const match = endpoint.match(/\/alerts\/([^\/]+)\/toggle\//);
                const alertId = match ? match[1] : null;
                const target = NetworkStore.alerts.find(a => String(a.id) === String(alertId));
                if (target) {
                    if (payload?.force_resolve) {
                        target.is_active = false;
                        target.severity = "resolved";
                    } else {
                        target.is_active = !target.is_active;
                        target.severity = target.is_active
                            ? (target.originalSeverity || (target.severity === "resolved" ? "warning" : target.severity))
                            : "resolved";
                        if (target.is_active) {
                            target.createdAtMs = Date.now();
                            target.ttlSec = RealtimeAlertEngine.getDefaultTtlSeconds(target);
                        }
                    }
                    RealtimeAlertEngine.recomputeLineSpeedFactors();
                    return { ok: true, server: false, id: target.id, is_active: target.is_active };
                }
            }

            if (endpoint.includes("/lines/") && endpoint.includes("/dispatch/")) {
                const match = endpoint.match(/\/lines\/([^\/]+)\/dispatch\//);
                const lineCode = match ? decodeURIComponent(match[1]) : payload?.line_code;
                const extraTrains = Math.max(1, Math.min(8, Number(payload?.extra_trains || 2)));
                return { ok: true, server: false, line_code: lineCode, extra_trains: extraTrains };
            }

            if (endpoint.includes("/demand/auto-dispatch/")) {
                return { ok: true, server: false, scenario: payload?.scenario || "auto" };
            }

            return { ok: true, server: false };
        },

        exportEditsAsJson() {
            const edits = this.getStoredEdits();
            const payload = {
                version: 1,
                exported_at: new Date().toISOString(),
                description: "Capa de modificaciones de usuario - Metrito SMyT",
                data: edits
            };
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `metrito_red_usuario_${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            setTimeout(() => {
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
            }, 100);
            showToast("✓ Archivo de respaldo JSON descargado");
        },

        async importEditsFromFile(file) {
            try {
                const text = await file.text();
                const parsed = JSON.parse(text);
                const edits = parsed.data || parsed;
                if (!edits || typeof edits !== "object") {
                    throw new Error("Estructura JSON inválida");
                }
                this.saveStoredEdits(edits);
                this.applyStoredEditsToStore();
                await refreshNetworkDataAndRender(true);
                showToast("✓ Capa de usuario importada exitosamente");
            } catch (err) {
                console.error("Error al importar JSON:", err);
                showToast("El archivo seleccionado no tiene un formato válido");
            }
        }
    };


    // =========================================================================
    // 1B. GESTOR DE HISTORIAL Y ACCIONES (DESHACER / REHACER - Ctrl+Z / Ctrl+Y)
    // =========================================================================
    const HistoryManager = {
        undoStack: [],
        redoStack: [],
        maxStack: 40,

        push(action) {
            this.undoStack.push(action);
            if (this.undoStack.length > this.maxStack) {
                this.undoStack.shift();
            }
            this.redoStack = [];
            this.updateButtons();
        },

        canUndo() {
            return this.undoStack.length > 0;
        },

        canRedo() {
            return this.redoStack.length > 0;
        },

        updateButtons() {
            const btnUndo = document.getElementById("btnEditorUndo");
            const btnRedo = document.getElementById("btnEditorRedo");
            if (btnUndo) btnUndo.disabled = !this.canUndo();
            if (btnRedo) btnRedo.disabled = !this.canRedo();
        },

        async undo() {
            if (!this.canUndo()) return;
            const action = this.undoStack.pop();
            try {
                if (action.type === "move_station") {
                    const st = NetworkStore.stationsById.get(action.stationId);
                    if (st) {
                        await ApiClient.post(`/api/stations/${action.stationId}/update/`, { x: action.oldX, y: action.oldY });
                        st.x = action.oldX;
                        st.y = action.oldY;
                    }
                } else if (action.type === "station_delete") {
                    const edits = ApiClient.getStoredEdits();
                    if (Array.isArray(edits.deletedStations)) {
                        edits.deletedStations = edits.deletedStations.filter(id => id !== action.stationId);
                        ApiClient.saveStoredEdits(edits);
                    }
                    if (action.stationObj) {
                        NetworkStore.stations.push(action.stationObj);
                        NetworkStore.stationsById.set(action.stationId, action.stationObj);
                    }
                } else if (action.type === "waypoints") {
                    await ApiClient.post(`/api/line-segments/${action.lsId}/waypoints/`, { waypoints: action.oldWaypoints });
                } else if (action.type === "route") {
                    await ApiClient.post(`/api/lines/${action.lineCode}/route/`, { stops: action.oldStops });
                }
                this.redoStack.push(action);
                await refreshNetworkDataAndRender();
                showToast(`Acción deshecha: ${action.description || action.type}`);
            } catch (err) {
                console.error("Error en Deshacer:", err);
                showToast("Error al deshacer acción");
            } finally {
                this.updateButtons();
            }
        },

        async redo() {
            if (!this.canRedo()) return;
            const action = this.redoStack.pop();
            try {
                if (action.type === "move_station") {
                    const st = NetworkStore.stationsById.get(action.stationId);
                    if (st) {
                        await ApiClient.post(`/api/stations/${action.stationId}/update/`, { x: action.newX, y: action.newY });
                        st.x = action.newX;
                        st.y = action.newY;
                    }
                } else if (action.type === "waypoints") {
                    await ApiClient.post(`/api/line-segments/${action.lsId}/waypoints/`, { waypoints: action.newWaypoints });
                } else if (action.type === "route") {
                    await ApiClient.post(`/api/lines/${action.lineCode}/route/`, { stops: action.newStops });
                }
                this.undoStack.push(action);
                await refreshNetworkDataAndRender();
                showToast(`Acción rehecha: ${action.description || action.type}`);
            } catch (err) {
                console.error("Error en Rehacer:", err);
                showToast("Error al rehacer acción");
            } finally {
                this.updateButtons();
            }
        }
    };

    function renderCorrespondenceLinesChecklist(checklistEl, selectEl, availableLines, remainingQuota) {
        const lines = Array.isArray(availableLines) ? availableLines : [];

        // 1. POBLAR SELECT DESPLEGABLE (Selector individual clásico y directo)
        if (selectEl) {
            if (remainingQuota <= 0) {
                selectEl.disabled = true;
                selectEl.innerHTML = '<option value="">(Límite de 10 correspondencias alcanzado)</option>';
            } else if (lines.length === 0) {
                selectEl.disabled = true;
                selectEl.innerHTML = '<option value="">(La estación ya pertenece a todas las líneas)</option>';
            } else {
                selectEl.disabled = false;
                const options = ['<option value="">-- Selecciona una línea destino --</option>'];
                for (const l of lines) {
                    options.push(`<option value="${escapeHtml(l.code)}">Línea ${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`);
                }
                selectEl.innerHTML = options.join("");
            }

            // Sincronización bidireccional: al elegir en el select, sincronizar casilla si existe checklist
            if (!selectEl.dataset.boundCorrSync) {
                selectEl.dataset.boundCorrSync = "true";
                selectEl.addEventListener("change", (e) => {
                    const val = e.target.value;
                    const hostChecklist = selectEl.id === "corrTargetLineSelect"
                        ? document.getElementById("corrTargetLinesChecklist")
                        : document.getElementById("modalCorrLinesChecklist");
                    if (hostChecklist) {
                        const cbs = hostChecklist.querySelectorAll(".js-corr-line-checkbox");
                        cbs.forEach(cb => {
                            cb.checked = Boolean(val && cb.value === val);
                        });
                    }
                });
            }
        }

        // 2. POBLAR CHECKLIST DE SELECCIÓN MÚLTIPLE (Opcional, hasta remainingQuota líneas)
        if (checklistEl) {
            if (remainingQuota <= 0) {
                checklistEl.innerHTML = `<div style="font-size:11.5px; color:#b91c1c; font-weight:600; padding:6px; background:#fef2f2; border-radius:4px;">⚠️ Límite alcanzado: Esta estación ya tiene el máximo permitido de 10 correspondencias. Desconecta alguna línea si deseas asociar otra.</div>`;
            } else if (lines.length === 0) {
                checklistEl.innerHTML = `<div style="font-size:11.5px; color:#64748b; font-style:italic; padding:6px;">La estación ya pertenece a todas las líneas del sistema.</div>`;
            } else {
                checklistEl.innerHTML = lines.map(l => {
                    const bg = l.color || "#0052ff";
                    const fg = typeof getBadgeTextColor === "function" ? getBadgeTextColor(bg, "#FFFFFF") : "#FFFFFF";
                    return `
                        <label class="corr-line-checkbox-item" style="display:flex; align-items:center; gap:8px; padding:4px 6px; border-radius:4px; cursor:pointer; font-size:12px; user-select:none;">
                            <input type="checkbox" class="js-corr-line-checkbox" value="${escapeHtml(l.code)}" style="cursor:pointer; accent-color:var(--primary, #0052ff);">
                            <span style="background:${bg}; color:${fg}; font-weight:700; font-size:10px; padding:1px 6px; border-radius:3px; min-width:22px; text-align:center;">
                                ${escapeHtml(l.code)}
                            </span>
                            <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#1e293b; font-weight:500;">
                                ${escapeHtml(l.name)}
                            </span>
                        </label>
                    `;
                }).join("");

                const checkboxes = checklistEl.querySelectorAll(".js-corr-line-checkbox");
                checkboxes.forEach(cb => {
                    cb.addEventListener("change", (e) => {
                        const checked = Array.from(checkboxes).filter(c => c.checked);
                        if (checked.length > remainingQuota) {
                            e.target.checked = false;
                            showToast(`Máximo 10 correspondencias por estación (solo puedes seleccionar hasta ${remainingQuota} en esta estación).`);
                            return;
                        }
                        if (selectEl) {
                            if (checked.length === 1) {
                                selectEl.value = checked[0].value;
                            } else {
                                selectEl.value = "";
                            }
                        }
                    });
                });
            }
        }
    }

    // =========================================================================
    // 1C. CONTROLADOR DE HERRAMIENTAS ACTIVAS DEL EDITOR VISUAL
    // =========================================================================
    const VisualEditorTools = {
        activeTool: null, // 'add_station' | 'connect_segment' | 'add_correspondence' | 'add_corridor'
        segmentSourceStationId: null,
        correspondenceSourceStationId: null,
        corridorSourceStationId: null,
        pendingLineCaller: null, // 'station' | 'segment' | null

        getActiveLineCode() {
            return NetworkStore.activeLineCode ||
                document.getElementById("edActiveLineSelect")?.value ||
                document.getElementById("editLineSelect")?.value ||
                (NetworkStore.lines[0] ? NetworkStore.lines[0].code : "1");
        },

        detectLineForConnection(st1, st2 = null) {
            const lines1 = (st1 && Array.isArray(st1.lines)) ? st1.lines : [];
            const lines2 = (st2 && Array.isArray(st2.lines)) ? st2.lines : [];

            // 1. Si ambas estaciones comparten una o más líneas, esa es la línea de unión
            if (lines1.length > 0 && lines2.length > 0) {
                const common = lines1.filter(c => lines2.includes(c));
                if (common.length > 0) {
                    if (NetworkStore.isolatedLineCode && common.includes(NetworkStore.isolatedLineCode)) {
                        return NetworkStore.isolatedLineCode;
                    }
                    if (NetworkStore.activeLineCode && common.includes(NetworkStore.activeLineCode)) {
                        return NetworkStore.activeLineCode;
                    }
                    return common[0];
                }
            }

            // 2. Si la línea aislada actual en el visor pertenece a st1 o st2
            if (NetworkStore.isolatedLineCode) {
                if (lines1.includes(NetworkStore.isolatedLineCode) || lines2.includes(NetworkStore.isolatedLineCode)) {
                    return NetworkStore.isolatedLineCode;
                }
            }

            // 3. Si la línea activa actualmente en la barra de herramientas pertenece a st1 o st2
            if (NetworkStore.activeLineCode) {
                if (lines1.includes(NetworkStore.activeLineCode) || lines2.includes(NetworkStore.activeLineCode)) {
                    return NetworkStore.activeLineCode;
                }
            }

            // 4. Extensión desde la estación origen: heredar su línea principal
            if (lines1.length > 0) {
                return lines1[0];
            }

            // 5. Si solo la estación destino tiene línea asignada
            if (lines2.length > 0) {
                return lines2[0];
            }

            // 6. Fallback neutro a la línea activa de la barra o la primera disponible en la red
            return this.getActiveLineCode();
        },

        clearActiveTool() {
            this.cancel();
        },

        setActiveLine(code) {
            if (!code) return;
            NetworkStore.activeLineCode = String(code);
            const sel = document.getElementById("edActiveLineSelect");
            if (sel && sel.value !== code) sel.value = code;
            const dot = document.getElementById("activeLineBadgeDot");
            const ln = NetworkStore.linesByCode.get(String(code));
            if (dot && ln) dot.style.background = ln.color || "#0055A4";
            const toolbarColorPicker = document.getElementById("edActiveLineColorPicker");
            if (toolbarColorPicker && ln && ln.color) toolbarColorPicker.value = ln.color;
            this.initActiveBranchPicker(ln);
            if (NetworkStore.editMode) {
                SchematicMapEngine.renderEditHandles();
            }
        },

        setActiveBranch(branchCode = "main") {
            const code = String(branchCode || "main").trim() || "main";
            NetworkStore.activeBranchCode = code;
            const sel = document.getElementById("edActiveBranchSelect");
            if (sel && Array.from(sel.options).some(o => o.value === code)) {
                sel.value = code;
            }
        },

        initActiveBranchPicker(lineObj = null) {
            const grp = document.getElementById("edBrtBranchGroup");
            const sel = document.getElementById("edActiveBranchSelect");
            if (!grp || !sel) return;
            const ln = lineObj || NetworkStore.linesByCode.get(this.getActiveLineCode());
            const isBrt = ln && ln.network_type === "bus_articulado";
            grp.classList.toggle("hidden", !isBrt);
            if (!isBrt) {
                NetworkStore.activeBranchCode = "main";
                sel.innerHTML = `<option value="main">Troncal principal</option>`;
                return;
            }
            const brtMeta = (ln.custom_geometry && ln.custom_geometry.brt_branches) || {};
            const branchMap = new Map([["main", "Troncal principal"]]);
            Object.entries(brtMeta).forEach(([bKey, info]) => {
                if (bKey && bKey !== "main") {
                    const label = (info && info.label) ? info.label : bKey;
                    const dir = (info && info.direction) ? ` (${info.direction})` : "";
                    branchMap.set(bKey, `${label}${dir}`);
                }
            });
            (ln.stops || []).forEach(s => {
                if (s.branch && s.branch !== "main" && !branchMap.has(s.branch)) {
                    branchMap.set(s.branch, s.branch);
                }
            });
            if (!branchMap.has(NetworkStore.activeBranchCode)) {
                NetworkStore.activeBranchCode = "main";
            }
            sel.innerHTML = Array.from(branchMap.entries()).map(([val, text]) =>
                `<option value="${escapeHtml(val)}" ${NetworkStore.activeBranchCode === val ? "selected" : ""}>${escapeHtml(text)}</option>`
            ).join("");
            sel.value = NetworkStore.activeBranchCode;
            if (!sel._hasBranchPickerSync) {
                sel._hasBranchPickerSync = true;
                sel.addEventListener("change", (e) => {
                    this.setActiveBranch(e.target.value);
                    const lbl = e.target.selectedOptions[0]?.textContent || e.target.value;
                    showToast(`Ramal activo (BRT): ${lbl}`);
                });
            }
        },

        initActiveLinePicker() {
            const sel = document.getElementById("edActiveLineSelect");
            if (!sel) return;
            sel.innerHTML = NetworkStore.lines.map(l =>
                `<option value="${escapeHtml(l.code)}" ${this.getActiveLineCode() === l.code ? "selected" : ""}>Línea ${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
            ).join("");
            const activeCode = this.getActiveLineCode();
            sel.value = activeCode;
            const dot = document.getElementById("activeLineBadgeDot");
            const curLn = NetworkStore.linesByCode.get(activeCode);
            if (dot && curLn) dot.style.background = curLn.color || "#0055A4";
            this.initActiveBranchPicker(curLn);

            if (!sel._hasLinePickerSync) {
                sel._hasLinePickerSync = true;
                sel.addEventListener("change", (e) => {
                    this.setActiveLine(e.target.value);
                    showToast(`Línea activa para trazar: Línea ${e.target.value}`);
                });
            }
        },

        setTool(tool) {
            if (this.activeTool === tool) {
                this.cancel();
                return;
            }
            this.activeTool = tool;
            this.segmentSourceStationId = null;
            this.correspondenceSourceStationId = null;

            document.body.classList.remove("tool-active-add_station", "tool-active-connect_segment", "tool-active-add_correspondence");
            document.querySelectorAll(".ed-tool-btn").forEach(b => b.classList.remove("active"));
            document.querySelectorAll(".svg-station-node.connect-source, .svg-station-node.corr-source-pulse, .svg-station-node.connect-target-hover").forEach(el => {
                el.classList.remove("connect-source", "corr-source-pulse", "connect-target-hover");
            });

            const statusBox = document.getElementById("edToolActiveStatus");
            const statusText = document.getElementById("edToolActiveText");

            if (tool === "add_station") {
                document.body.classList.add("tool-active-add_station");
                document.getElementById("btnToolAddStation")?.classList.add("active");
                if (statusBox && statusText) {
                    statusText.textContent = "Haz clic en cualquier punto del mapa para colocar la nueva estación";
                    statusBox.classList.remove("hidden");
                }
            } else if (tool === "connect_segment") {
                document.body.classList.add("tool-active-connect_segment");
                document.getElementById("btnToolAddSegment")?.classList.add("active");
                const lineCode = this.getActiveLineCode();
                const ln = NetworkStore.linesByCode.get(lineCode);
                const lineName = ln ? `Línea ${ln.code}` : "Línea activa";
                if (statusBox && statusText) {
                    statusText.textContent = `Modo Trazado (${lineName}): Clic en una estación o lienzo para iniciar el trazo.`;
                    statusBox.classList.remove("hidden");
                }
                showToast(`Modo Trazado activo para ${lineName}. Haz clic en estaciones o el mapa para unir.`);
            } else if (tool === "add_correspondence") {
                document.body.classList.add("tool-active-add_correspondence");
                document.getElementById("btnToolAddCorrespondence")?.classList.add("active");
                if (statusBox && statusText) {
                    statusText.textContent = "Haz clic en la 1ra estación para conectar correspondencia directamente en el plano";
                    statusBox.classList.remove("hidden");
                }
            } else if (tool === "add_corridor") {
                document.body.classList.add("tool-active-add_corridor");
                document.getElementById("btnToolAddCorridor")?.classList.add("active");
                if (statusBox && statusText) {
                    statusText.textContent = "Haz clic en la 1ra estación para iniciar el pasillo de correspondencia peatonal";
                    statusBox.classList.remove("hidden");
                }
            }
        },

        cancel() {
            this.activeTool = null;
            this.segmentSourceStationId = null;
            this.correspondenceSourceStationId = null;
            this.corridorSourceStationId = null;
            document.body.classList.remove("tool-active-add_station", "tool-active-connect_segment", "tool-active-add_correspondence", "tool-active-add_corridor");
            document.querySelectorAll(".ed-tool-btn").forEach(b => b.classList.remove("active"));
            document.querySelectorAll(".svg-station-node.connect-source, .svg-station-node.corr-source-pulse, .svg-station-node.connect-target-hover").forEach(el => {
                el.classList.remove("connect-source", "corr-source-pulse", "connect-target-hover");
            });
            document.getElementById("edToolActiveStatus")?.classList.add("hidden");
            SchematicMapEngine.renderRubberBand(null);
        },

        openNewStationModal(x = null, y = null, initialLine = null, insertBetween = null) {
            const modal = document.getElementById("modalNewStation");
            if (!modal) return;
            const inputX = document.getElementById("newStationX");
            const inputY = document.getElementById("newStationY");
            const inputName = document.getElementById("newStationName");
            const selectLine = document.getElementById("newStationInitialLine");
            const inputS1 = document.getElementById("newStationInsertS1");
            const inputS2 = document.getElementById("newStationInsertS2");
            const inputInsertLine = document.getElementById("newStationInsertLine");

            let posX = x;
            let posY = y;
            if (posX == null || posY == null || isNaN(posX) || isNaN(posY)) {
                if (SchematicMapEngine.viewBox) {
                    posX = Math.round((SchematicMapEngine.viewBox.x + SchematicMapEngine.viewBox.w / 2) * 2) / 2;
                    posY = Math.round((SchematicMapEngine.viewBox.y + SchematicMapEngine.viewBox.h / 2) * 2) / 2;
                } else {
                    posX = 2120.0;
                    posY = 1860.0;
                }
            }

            if (inputX) inputX.value = (Math.round(Number(posX) * 2) / 2).toFixed(1);
            if (inputY) inputY.value = (Math.round(Number(posY) * 2) / 2).toFixed(1);
            if (inputName) {
                inputName.value = `Estación ${NetworkStore.stations.length + 1}`;
                setTimeout(() => {
                    inputName.focus();
                    inputName.select();
                }, 50);
            }

            if (selectLine) {
                const curEditLine = document.getElementById("editLineSelect")?.value;
                const chosenLine = initialLine || NetworkStore.isolatedLineCode || curEditLine || "";
                selectLine.innerHTML = '<option value="">(Ninguna: estación independiente / huérfana)</option>' +
                    NetworkStore.lines.map(l =>
                        `<option value="${escapeHtml(l.code)}" ${chosenLine === l.code ? "selected" : ""}>Línea ${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
                    ).join("");
                if (chosenLine) {
                    selectLine.value = chosenLine;
                }
            }

            if (inputS1) inputS1.value = insertBetween?.s1Id ? String(insertBetween.s1Id) : "";
            if (inputS2) inputS2.value = insertBetween?.s2Id ? String(insertBetween.s2Id) : "";
            if (inputInsertLine) inputInsertLine.value = initialLine || "";

            modal.classList.remove("hidden");
        },

        openNewLineModal() {
            const modal = document.getElementById("modalNewLine");
            if (!modal) return;
            const inputCode = document.getElementById("newLineCode");
            const inputName = document.getElementById("newLineName");
            if (inputCode) inputCode.value = "";
            if (inputName) inputName.value = "";
            modal.classList.remove("hidden");
            setTimeout(() => inputCode?.focus(), 50);
        },

        openNewSegmentModal(fromId = null, toId = null) {
            const modal = document.getElementById("modalNewSegment");
            if (!modal) return;
            const selLine = document.getElementById("newSegmentLineSelect");
            const selFrom = document.getElementById("newSegmentFromSelect");
            const selTo = document.getElementById("newSegmentToSelect");

            // Sincronizar línea por defecto automáticamente detectada según las estaciones
            let defaultLineCode = NetworkStore.isolatedLineCode || document.getElementById("editLineSelect")?.value;
            if (fromId || toId) {
                const stFrom = fromId ? NetworkStore.stationsById.get(Number(fromId)) : null;
                const stTo = toId ? NetworkStore.stationsById.get(Number(toId)) : null;
                defaultLineCode = this.detectLineForConnection(stFrom, stTo);
            }

            if (selLine) {
                selLine.innerHTML = NetworkStore.lines.map(l =>
                    `<option value="${escapeHtml(l.code)}" ${defaultLineCode === l.code ? "selected" : ""}>Línea ${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
                ).join("");
            }

            const updateStationSelects = () => {
                const activeLineCode = selLine ? selLine.value : defaultLineCode;
                const sortedStations = NetworkStore.getSortedStations();

                const buildOptions = (currentVal) => {
                    return sortedStations.map(s => {
                        const hasLine = Array.isArray(s.lines) && s.lines.length > 0;
                        const belongsToLine = !activeLineCode || (hasLine && s.lines.includes(activeLineCode));
                        const isIndependent = !hasLine;
                        const isForbidden = !belongsToLine && !isIndependent;
                        const lineLabel = hasLine ? `(Líneas: ${s.lines.join("/")})` : "(Independiente)";
                        const disAttr = isForbidden ? "disabled" : "";
                        const note = isForbidden ? " [Otra línea]" : "";
                        const selAttr = String(s.id) === String(currentVal) ? "selected" : "";
                        return `<option value="${s.id}" ${disAttr} ${selAttr}>${escapeHtml(s.name)} ${escapeHtml(lineLabel)}${note}</option>`;
                    }).join("");
                };

                if (selFrom && selTo) {
                    const curFrom = selFrom.value || String(fromId || "");
                    const curTo = selTo.value || String(toId || "");
                    selFrom.innerHTML = buildOptions(curFrom);
                    selTo.innerHTML = buildOptions(curTo);
                }
            };

            updateStationSelects();

            if (selLine && !selLine.dataset.hasSegmentSync) {
                selLine.dataset.hasSegmentSync = "1";
                selLine.addEventListener("change", () => updateStationSelects());
            }

            if (fromId && selFrom) selFrom.value = String(fromId);
            if (toId && selTo) selTo.value = String(toId);
            else if (fromId && selTo) {
                const sortedStations = NetworkStore.getSortedStations();
                const activeLineCode = selLine ? selLine.value : defaultLineCode;
                const candidate = sortedStations.find(s =>
                    s.id !== Number(fromId) &&
                    (!activeLineCode || !s.lines || s.lines.length === 0 || s.lines.includes(activeLineCode))
                );
                if (candidate) selTo.value = String(candidate.id);
            }

            modal.classList.remove("hidden");
        },

        openCorrespondenceModal(stationId = null) {
            const modal = document.getElementById("modalNewCorrespondence");
            if (!modal) return;
            const inputStation = document.getElementById("modalCorrStationSelect");
            const linesText = document.getElementById("modalCorrStationLinesText");
            const capacityBadge = document.getElementById("modalCorrCapacityBadge");
            const checklist = document.getElementById("modalCorrLinesChecklist");
            const selLine = document.getElementById("modalCorrLineSelect");
            const submitBtn = document.getElementById("btnSubmitModalCorr");

            const sorted = NetworkStore.getSortedStations();
            if (inputStation) {
                inputStation.innerHTML = sorted.map(s =>
                    `<option value="${s.id}">${escapeHtml(s.name)}</option>`
                ).join("");
                const chosenId = stationId || NetworkStore.selectedStationId || (sorted[0] ? sorted[0].id : null);
                if (chosenId) {
                    inputStation.value = String(chosenId);
                }
            }

            const updateModalLines = () => {
                const curId = inputStation ? Number(inputStation.value) : Number(stationId);
                const curSt = NetworkStore.stationsById.get(curId);
                const served = curSt && Array.isArray(curSt.lines) ? new Set(curSt.lines) : new Set();
                const currentCount = served.size;
                const remainingQuota = Math.max(0, 10 - currentCount);

                if (linesText && curSt) {
                    linesText.textContent = `Líneas actuales: ${curSt.lines.join(", ") || "Ninguna"}`;
                }
                if (capacityBadge) {
                    capacityBadge.textContent = `${currentCount}/10 líneas`;
                    capacityBadge.style.background = currentCount >= 10 ? "#fee2e2" : "#e2e8f0";
                    capacityBadge.style.color = currentCount >= 10 ? "#b91c1c" : "#334155";
                }
                if (submitBtn) {
                    submitBtn.disabled = remainingQuota <= 0;
                }

                const available = NetworkStore.lines.filter(l => !served.has(l.code));
                renderCorrespondenceLinesChecklist(checklist, selLine, available, remainingQuota);
            };

            updateModalLines();
            if (inputStation && !inputStation.dataset.boundChange) {
                inputStation.dataset.boundChange = "true";
                inputStation.addEventListener("change", updateModalLines);
            }

            const btnAll = document.getElementById("btnSelectAllModalLines");
            if (btnAll && !btnAll.dataset.bound) {
                btnAll.dataset.bound = "true";
                btnAll.addEventListener("click", () => {
                    const curId = inputStation ? Number(inputStation.value) : Number(stationId);
                    const curSt = NetworkStore.stationsById.get(curId);
                    const count = curSt && Array.isArray(curSt.lines) ? curSt.lines.length : 0;
                    const quota = Math.max(0, 10 - count);
                    const cbs = checklist ? Array.from(checklist.querySelectorAll(".js-corr-line-checkbox")) : [];
                    let checkedSoFar = 0;
                    cbs.forEach(cb => {
                        if (checkedSoFar < quota) {
                            cb.checked = true;
                            checkedSoFar++;
                        } else {
                            cb.checked = false;
                        }
                    });
                    if (selLine) {
                        const checked = cbs.filter(c => c.checked);
                        if (checked.length === 1) {
                            selLine.value = checked[0].value;
                        } else {
                            selLine.value = "";
                        }
                    }
                });
            }

            const btnClear = document.getElementById("btnClearModalLines");
            if (btnClear && !btnClear.dataset.bound) {
                btnClear.dataset.bound = "true";
                btnClear.addEventListener("click", () => {
                    const cbs = checklist ? checklist.querySelectorAll(".js-corr-line-checkbox") : [];
                    cbs.forEach(cb => { cb.checked = false; });
                    if (selLine) {
                        selLine.value = "";
                    }
                });
            }

            modal.classList.remove("hidden");
        },

        handleStationClickForSegment(stId) {
            const st = NetworkStore.stationsById.get(stId);
            if (!st) return;

            if (this.segmentSourceStationId === null) {
                this.segmentSourceStationId = stId;
                document.querySelectorAll(".svg-station-node.connect-source").forEach(el => el.classList.remove("connect-source"));
                const nodeEl = document.querySelector(`.svg-station-node[data-station-id="${stId}"]`);
                if (nodeEl) nodeEl.classList.add("connect-source");

                // Auto-detectar de forma neutra la línea de la estación origen y sincronizar la barra y la vista
                const lineCode = this.detectLineForConnection(st, null);
                this.setActiveLine(lineCode);

                const statusText = document.getElementById("edToolActiveText");
                if (statusText) {
                    statusText.textContent = `Origen: ${st.name} (Línea ${lineCode}). Clic en la siguiente estación o lienzo para unir. (Esc: terminar)`;
                }
                showToast(`Origen fijado en ${st.name}. Clic en el siguiente punto para unir en Línea ${lineCode}.`);
            } else {
                const fromId = this.segmentSourceStationId;
                const toId = stId;
                if (fromId === toId) {
                    showToast("Haz clic en otra estación o en el mapa para trazar.");
                    return;
                }
                this.connectStationsDirectly(fromId, toId);
            }
        },

        async connectStationsDirectly(fromId, toId, targetLineCode = null, targetBranch = null) {
            const st1 = NetworkStore.stationsById.get(fromId);
            const st2 = NetworkStore.stationsById.get(toId);
            if (!st1 || !st2) return;

            const lineCode = targetLineCode || this.detectLineForConnection(st1, st2);
            this.setActiveLine(lineCode);
            const lnObj = NetworkStore.linesByCode.get(lineCode);
            const branchCode = (lnObj && lnObj.network_type === "bus_articulado")
                ? (targetBranch || NetworkStore.activeBranchCode || "main")
                : "main";

            try {
                const res = await ApiClient.post("/api/line-segments/create/", {
                    line_code: lineCode,
                    from_station_id: fromId,
                    to_station_id: toId,
                    auto_correspondence: true,
                    branch: branchCode
                });

                if (!res.ok) {
                    showToast(res.error || "No se pudo conectar el tramo");
                    return;
                }

                if (!Array.isArray(st1.lines)) st1.lines = [];
                if (!Array.isArray(st2.lines)) st2.lines = [];
                if (!st1.lines.includes(lineCode)) st1.lines.push(lineCode);
                if (!st2.lines.includes(lineCode)) st2.lines.push(lineCode);
                st1.is_transfer = st1.lines.length > 1;
                st2.is_transfer = st2.lines.length > 1;

                await refreshNetworkDataAndRender();

                HistoryManager.push({
                    type: "segment_create",
                    lineCode,
                    fromId,
                    toId,
                    description: `Unir ${st1.name} ↔ ${st2.name} en Línea ${lineCode}${branchCode !== "main" ? ` (${branchCode})` : ""}`
                });

                showToast(`✓ Conectado: ${st1.name} ↔ ${st2.name} en Línea ${lineCode}${branchCode !== "main" ? ` · Ramal` : ""}`);

                // Finalizar la conexión: limpiar la guía inmediatamente y desactivar la herramienta
                this.cancel();
            } catch (err) {
                console.error("Error al conectar tramo directo:", err);
                showToast("Error al conectar estaciones");
            }
        },

        async createAndConnectNewStation(x, y) {
            let lineCode = this.getActiveLineCode();
            if (this.segmentSourceStationId !== null) {
                const st1 = NetworkStore.stationsById.get(this.segmentSourceStationId);
                lineCode = this.detectLineForConnection(st1, null);
                this.setActiveLine(lineCode);
            }
            const hasSource = this.segmentSourceStationId !== null;
            const lnObj = NetworkStore.linesByCode.get(lineCode);
            const branchCode = (lnObj && lnObj.network_type === "bus_articulado")
                ? (NetworkStore.activeBranchCode || "main")
                : "main";
            try {
                const newName = `Estación ${NetworkStore.stations.length + 1}`;
                const res = await ApiClient.post("/api/stations/create/", {
                    name: newName,
                    x: Math.round(x * 2) / 2,
                    y: Math.round(y * 2) / 2,
                    initial_line: hasSource ? null : lineCode,
                    lines: hasSource ? [] : [lineCode],
                    branch: branchCode,
                    infrastructure_type: "subterraneo",
                    operational_status: "operational",
                    platforms_count: 2
                });

                if (!res.ok) {
                    showToast(res.error || "Error creando estación");
                    return;
                }

                const resData = res.data || res;
                const newStId = resData.created_id || (resData.station ? resData.station.id : (res.station ? res.station.id : null));
                await refreshNetworkDataAndRender();

                if (hasSource && newStId) {
                    await this.connectStationsDirectly(this.segmentSourceStationId, newStId, lineCode, branchCode);
                } else if (newStId) {
                    this.segmentSourceStationId = newStId;
                    const nodeEl = document.querySelector(`.svg-station-node[data-station-id="${newStId}"]`);
                    if (nodeEl) nodeEl.classList.add("connect-source");
                    showToast(`Estación ${newName} creada. Haz clic en el siguiente punto para unir en Línea ${lineCode}.`);
                }
            } catch (err) {
                console.error("Error creando estación al trazar:", err);
                showToast("Error al trazar nuevo punto");
            }
        },

        handleStationClickForCorrespondence(stId) {
            const st = NetworkStore.stationsById.get(stId);
            if (!st) return;

            if (this.correspondenceSourceStationId === null) {
                this.correspondenceSourceStationId = stId;
                const nodeEl = document.querySelector(`.svg-station-node[data-station-id="${stId}"]`);
                if (nodeEl) nodeEl.classList.add("corr-source-pulse");
                const statusText = document.getElementById("edToolActiveText");
                if (statusText) {
                    statusText.textContent = `Estación 1: ${st.name}. Ahora haz clic en la 2da estación para unirlas directamente como correspondencia.`;
                }
                showToast(`Paso 1: ${st.name} seleccionada. Haz clic en la 2da estación.`);
                ControlCenterUI.selectStation(stId);
            } else {
                const st1Id = this.correspondenceSourceStationId;
                const st2Id = stId;
                if (st1Id === st2Id) {
                    showToast("Selecciona una estación destino diferente");
                    return;
                }
                const st1 = NetworkStore.stationsById.get(st1Id);
                const st2 = NetworkStore.stationsById.get(st2Id);
                this.cancel();
                this.establishManualCorrespondence(st1Id, st2Id, st1 ? st1.name : "", st2 ? st2.name : "");
            }
        },

        async establishManualCorrespondence(st1Id, st2Id, st1Name = "", st2Name = "") {
            try {
                const res = await ApiClient.post("/api/correspondences/", {
                    station_id: st1Id,
                    station_id_2: st2Id,
                    from_station_id: st1Id,
                    to_station_id: st2Id
                });
                if (!res.ok) {
                    showToast(res.error || "No se pudo conectar correspondencia");
                    return;
                }
                await refreshNetworkDataAndRender(true);
                HistoryManager.push({
                    type: "correspondence",
                    stationId: st1Id,
                    stationId2: st2Id,
                    description: `Transbordo manual entre ${st1Name} y ${st2Name}`
                });
                const msgMode = res.server ? "" : " (guardado localmente)";
                showToast(`✓ Transbordo conectado entre ${st1Name} y ${st2Name}${msgMode}`);
            } catch (err) {
                console.error("Error al establecer correspondencia manual:", err);
                showToast("Error al conectar correspondencia");
            }
        },

        handleStationClickForCorridor(stId) {
            const st = NetworkStore.stationsById.get(stId);
            if (!st) return;

            if (this.corridorSourceStationId === null) {
                this.corridorSourceStationId = stId;
                const nodeEl = document.querySelector(`.svg-station-node[data-station-id="${stId}"]`);
                if (nodeEl) nodeEl.classList.add("corr-source-pulse");
                const statusText = document.getElementById("edToolActiveText");
                if (statusText) {
                    statusText.textContent = `Estación 1: ${st.name}. Clic en la 2da estación para enlazar el pasillo de correspondencia.`;
                }
                showToast(`Paso 1: ${st.name} seleccionada. Ahora haz clic en la 2da estación.`);
                ControlCenterUI.selectStation(stId);
            } else {
                const st1Id = this.corridorSourceStationId;
                const st2Id = stId;
                if (st1Id === st2Id) {
                    showToast("Selecciona una estación destino diferente");
                    return;
                }
                const st1 = NetworkStore.stationsById.get(st1Id);
                const st2 = NetworkStore.stationsById.get(st2Id);
                this.cancel();
                this.establishTransferCorridor(st1Id, st2Id, st1 ? st1.name : "", st2 ? st2.name : "");
            }
        },

        async establishTransferCorridor(st1Id, st2Id, st1Name = "", st2Name = "") {
            try {
                const st1 = NetworkStore.stationsById.get(st1Id);
                const st2 = NetworkStore.stationsById.get(st2Id);
                const snappedWps = (st1 && st2 && typeof SchematicMapEngine.computeAutoAlignedCorridorWaypoints === "function")
                    ? SchematicMapEngine.computeAutoAlignedCorridorWaypoints([st1.x, st1.y], [st2.x, st2.y], "octilinear")
                    : [];
                const dPx = (st1 && st2 && typeof SchematicMapEngine.computePolylineLength === "function")
                    ? SchematicMapEngine.computePolylineLength([[st1.x, st1.y], ...snappedWps, [st2.x, st2.y]])
                    : ((st1 && st2) ? Math.hypot(st2.x - st1.x, st2.y - st1.y) : 50);
                const dMeters = Math.max(30, Math.round(dPx * 18.5));
                const walkMin = Math.max(1, Math.round(dMeters / 75));

                const res = await ApiClient.createTransferCorridor({
                    station_id: st1Id,
                    station_id_2: st2Id,
                    from_station_id: st1Id,
                    to_station_id: st2Id,
                    distance_meters: dMeters,
                    distance_m: dMeters,
                    walking_minutes: walkMin,
                    waypoints: snappedWps,
                    snap: true,
                    snap_mode: "octilinear"
                });

                if (!res.ok && !res.data && !res.corridor) {
                    showToast(res.error || "No se pudo crear el pasillo de correspondencia");
                    return;
                }

                await refreshNetworkDataAndRender(true);
                showToast(`✓ Pasillo de correspondencia auto-alineado entre ${st1Name || 'Estación 1'} y ${st2Name || 'Estación 2'} (${dMeters}m)`);
            } catch (err) {
                console.error("Error al crear pasillo de correspondencia:", err);
                showToast("Error al crear pasillo de correspondencia");
            }
        },

        async expandActiveLineSpacing() {
            const lineCode = this.getActiveLineCode();
            const ln = NetworkStore.linesByCode.get(lineCode);
            if (!ln || !Array.isArray(ln.stops) || ln.stops.length < 2) {
                showToast("Selecciona una línea con al menos 2 estaciones para ampliar distancias");
                return;
            }

            const stopStations = ln.stops.map(s => NetworkStore.stationsById.get(s.station_id)).filter(Boolean);
            if (stopStations.length < 2) return;

            const avgX = stopStations.reduce((acc, s) => acc + s.x, 0) / stopStations.length;
            const avgY = stopStations.reduce((acc, s) => acc + s.y, 0) / stopStations.length;

            let movedCount = 0;
            for (const st of stopStations) {
                const isExclusive = !st.lines || st.lines.length <= 1;
                const factor = isExclusive ? 1.25 : 1.10;
                const newX = Math.round((avgX + (st.x - avgX) * factor) / 10) * 10;
                const newY = Math.round((avgY + (st.y - avgY) * factor) / 10) * 10;
                if (newX !== st.x || newY !== st.y) {
                    st.x = newX;
                    st.y = newY;
                    await ApiClient.updateStation(st.id, { x: newX, y: newY });
                    movedCount++;
                }
            }

            SchematicMapEngine.renderTracksAndStations();
            showToast(`⚡ Se ampliaron las distancias de ${movedCount} estaciones en Línea ${lineCode} (+25%)`);
        }
    };

    // =========================================================================
    // Menú Contextual Rápido (Click Derecho) en el Plano Esquemático
    // =========================================================================
    const ContextMenuManager = {
        el: null,

        init() {
            this.el = document.getElementById("metroContextMenu");
            const viewport = document.getElementById("schematicViewport");
            if (!viewport || !this.el) return;

            viewport.addEventListener("contextmenu", (e) => this.handleContextMenu(e));

            // Cerrar menú al hacer clic fuera o presionar Escape
            window.addEventListener("click", (e) => {
                if (this.el && !this.el.contains(e.target)) {
                    this.hide();
                }
            });
            window.addEventListener("contextmenu", (e) => {
                if (this.el && !this.el.contains(e.target) && !viewport.contains(e.target)) {
                    this.hide();
                }
            });
            window.addEventListener("keydown", (e) => {
                if (e.key === "Escape") this.hide();
            });
        },

        hide() {
            if (this.el) {
                this.el.classList.add("hidden");
                this.el.innerHTML = "";
            }
        },

        show(x, y, itemsHtml) {
            if (!this.el) return;
            this.el.innerHTML = itemsHtml;
            this.el.classList.remove("hidden");

            const menuWidth = 245;
            const menuHeight = this.el.offsetHeight || 220;
            const maxX = window.innerWidth - menuWidth - 12;
            const maxY = window.innerHeight - menuHeight - 12;
            const left = Math.min(x, maxX);
            const top = Math.min(y, maxY);

            this.el.style.left = `${Math.max(10, left)}px`;
            this.el.style.top = `${Math.max(10, top)}px`;
        },

        handleContextMenu(e) {
            if (e.target.closest(".svg-waypoint-handle") || e.target.closest(".svg-corridor-waypoint-handle")) {
                return;
            }

            e.preventDefault();
            e.stopPropagation();

            // 1. Detectar si el clic derecho fue sobre una estación
            const stationNode = e.target.closest(".svg-station-node, .svg-station-label, .svg-terminal-badge");
            const stationId = stationNode ? Number(stationNode.dataset.stationId) : null;
            const st = stationId ? NetworkStore.stationsById.get(stationId) : null;

            if (st) {
                this.renderStationMenu(e.clientX, e.clientY, st);
                return;
            }

            // 1B. Detectar si el clic derecho fue sobre un pasillo de correspondencia
            const corrNode = e.target.closest(".svg-transfer-corridor");
            if (corrNode) {
                const corrId = corrNode.dataset.corridorId;
                const corridor = NetworkStore.transferCorridorsById.get(corrId);
                if (corridor) {
                    this.renderCorridorMenu(e.clientX, e.clientY, corridor);
                    return;
                }
            }

            // 2. Detectar si el clic derecho fue sobre un tramo de línea
            const trackHit = e.target.closest(".svg-track-hit");
            if (trackHit) {
                const lineCode = trackHit.dataset.lineCode;
                const s1Id = Number(trackHit.dataset.s1Id);
                const s2Id = Number(trackHit.dataset.s2Id);
                const svgPt = SchematicMapEngine.clientToSvgCoords(e.clientX, e.clientY);
                this.renderTrackMenu(e.clientX, e.clientY, lineCode, s1Id, s2Id, svgPt.x, svgPt.y);
                return;
            }

            // 3. Clic derecho en el lienzo vacío del plano
            const svgPt = SchematicMapEngine.clientToSvgCoords(e.clientX, e.clientY);
            this.renderCanvasMenu(e.clientX, e.clientY, svgPt.x, svgPt.y);
        },

        renderStationMenu(clientX, clientY, st) {
            const lines = Array.isArray(st.lines) ? st.lines : [];
            const isStationConst = st.operational_status === "construction";
            let corrConstHtml = "";
            if (lines.length > 1) {
                corrConstHtml = `
                    <div class="ctx-divider"></div>
                    <div style="padding:4px 12px 2px; font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase;">Correspondencia en Obra:</div>
                ` + lines.map(c => {
                    const ln = NetworkStore.linesByCode.get(c);
                    const bg = ln ? ln.color : "#475569";
                    const lStatus = SchematicMapEngine.getStationLineStatus(st, c);
                    const isLConst = lStatus === "construction";
                    return `
                        <button type="button" class="ctx-item js-ctx-toggle-corr-const" data-station-id="${st.id}" data-line-code="${escapeHtml(c)}">
                            <span class="ctx-line-badge" style="background:${bg};">${escapeHtml(c)}</span>
                            <span>${isLConst ? "✓ Activar Corresp. Línea " : "🚧 Corresp. Línea "}${escapeHtml(c)}${isLConst ? "" : " en Obra"}</span>
                        </button>
                    `;
                }).join("");
            }

            let linesHtml = "";
            if (lines.length > 0) {
                linesHtml = `
                    <div class="ctx-divider"></div>
                    <div style="padding:4px 12px 2px; font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase;">Quitar de Línea:</div>
                ` + lines.map(c => {
                    const ln = NetworkStore.linesByCode.get(c);
                    const bg = ln ? ln.color : "#475569";
                    return `
                        <button type="button" class="ctx-item js-ctx-remove-line" data-station-id="${st.id}" data-line-code="${escapeHtml(c)}">
                            <span class="ctx-line-badge" style="background:${bg};">${escapeHtml(c)}</span>
                            <span>✕ Quitar de Línea ${escapeHtml(c)}</span>
                        </button>
                    `;
                }).join("");
            } else {
                linesHtml = `
                    <div class="ctx-divider"></div>
                    <div style="padding:4px 12px; font-size:11px; color:#64748b; font-style:italic;">Estación independiente (huérfana)</div>
                `;
            }

            const html = `
                <div class="context-menu-header">Estación: ${escapeHtml(st.name)}</div>
                <button type="button" class="ctx-item js-ctx-create-station-near" data-station-id="${st.id}">
                    <span>＋</span> <span>Crear Estación (Create Station)</span>
                </button>
                <button type="button" class="ctx-item js-ctx-connect-segment" data-station-id="${st.id}">
                    <span>⚡</span> <span>Conectar Trazo a otra Estación</span>
                </button>
                <button type="button" class="ctx-item js-ctx-add-corr" data-station-id="${st.id}">
                    <span>⇄</span> <span>Añadir a Línea (Transbordo)</span>
                </button>
                <button type="button" class="ctx-item js-ctx-edit-inspector" data-station-id="${st.id}">
                    <span>✎</span> <span>Editar Estación en Inspector</span>
                </button>
                <button type="button" class="ctx-item js-ctx-auto-align-station" data-station-id="${st.id}">
                    <span>⚡</span> <span>Auto-alinear Recto (0° / 45° / 90°)</span>
                </button>
                <button type="button" class="ctx-item js-ctx-toggle-station-const" data-station-id="${st.id}">
                    <span>${isStationConst ? "✓" : "🚧"}</span> <span>${isStationConst ? "Marcar Estación Operativa" : "Poner Estación en Construcción"}</span>
                </button>
                ${corrConstHtml}
                ${linesHtml}
                <div class="ctx-divider"></div>
                <button type="button" class="ctx-item danger js-ctx-delete-station" data-station-id="${st.id}">
                    <span>🗑</span> <span>Eliminar Estación</span>
                </button>
            `;

            this.show(clientX, clientY, html);
            this.bindStationMenuEvents(st);
        },

        bindStationMenuEvents(st) {
            this.el.querySelector(".js-ctx-create-station-near")?.addEventListener("click", () => {
                this.hide();
                const defaultLine = Array.isArray(st.lines) && st.lines.length > 0 ? st.lines[0] : null;
                VisualEditorTools.openNewStationModal(st.x + 40, st.y + 40, defaultLine);
            });

            this.el.querySelector(".js-ctx-connect-segment")?.addEventListener("click", () => {
                this.hide();
                VisualEditorTools.setTool("connect_segment");
                VisualEditorTools.handleStationClickForSegment(st.id);
            });

            this.el.querySelector(".js-ctx-add-corr")?.addEventListener("click", () => {
                this.hide();
                VisualEditorTools.openCorrespondenceModal(st.id);
            });

            this.el.querySelector(".js-ctx-edit-inspector")?.addEventListener("click", () => {
                this.hide();
                ControlCenterUI.selectStation(st.id);
                ControlCenterUI.switchRightTab("editor");
                document.querySelector('.ed-subtab[data-edtab="station"]')?.click();
                ControlCenterUI.loadStationIntoEditor(st.id);
            });

            this.el.querySelector(".js-ctx-auto-align-station")?.addEventListener("click", async () => {
                this.hide();
                await ControlCenterUI.autoAlignStation(st.id);
            });

            this.el.querySelector(".js-ctx-toggle-station-const")?.addEventListener("click", async () => {
                this.hide();
                await ControlCenterUI.toggleStationConstruction(st.id);
            });

            this.el.querySelectorAll(".js-ctx-toggle-corr-const").forEach(btn => {
                btn.addEventListener("click", async () => {
                    this.hide();
                    await ControlCenterUI.toggleStationLineConstruction(st.id, btn.dataset.lineCode);
                });
            });

            this.el.querySelectorAll(".js-ctx-remove-line").forEach(btn => {
                btn.addEventListener("click", async () => {
                    this.hide();
                    const lineCode = btn.dataset.lineCode;
                    await ControlCenterUI.disconnectStationFromLine(st.id, lineCode);
                });
            });

            this.el.querySelector(".js-ctx-delete-station")?.addEventListener("click", async () => {
                this.hide();
                await ControlCenterUI.deleteStation(st.id, st.name);
            });
        },

        renderCorridorMenu(clientX, clientY, corridor) {
            const s1Id = Number(corridor.station1_id || corridor.from_station_id || corridor.fromStationId);
            const s2Id = Number(corridor.station2_id || corridor.to_station_id || corridor.toStationId);
            const st1 = NetworkStore.stationsById.get(s1Id);
            const st2 = NetworkStore.stationsById.get(s2Id);
            const s1Name = st1 ? st1.name : (corridor.station1_name || "Estación 1");
            const s2Name = st2 ? st2.name : (corridor.station2_name || "Estación 2");
            const isConst = corridor.status === "construction";

            const html = `
                <div class="context-menu-header">Pasillo: ${escapeHtml(s1Name)} ⇄ ${escapeHtml(s2Name)}</div>
                <button type="button" class="ctx-item js-ctx-align-corridor-oct">
                    <span>⚡</span> <span>Auto-alinear Pasillo (0° / 45° / 90°)</span>
                </button>
                <button type="button" class="ctx-item js-ctx-align-corridor-ortho">
                    <span>⎯</span> <span>Enderezar Ortogonal (90° / 180°)</span>
                </button>
                <button type="button" class="ctx-item js-ctx-toggle-corridor-const">
                    <span>${isConst ? "✓" : "🚧"}</span> <span>${isConst ? "Marcar Pasillo Operativo" : "Poner Pasillo en Construcción"}</span>
                </button>
                <div class="ctx-divider"></div>
                <button type="button" class="ctx-item danger js-ctx-delete-corridor">
                    <span>🗑</span> <span>Eliminar Pasillo</span>
                </button>
            `;

            this.show(clientX, clientY, html);
            this.el.querySelector(".js-ctx-align-corridor-oct")?.addEventListener("click", async () => {
                this.hide();
                await ControlCenterUI.autoAlignCorridor(corridor.id, "octilinear");
            });
            this.el.querySelector(".js-ctx-align-corridor-ortho")?.addEventListener("click", async () => {
                this.hide();
                await ControlCenterUI.autoAlignCorridor(corridor.id, "orthogonal");
            });
            this.el.querySelector(".js-ctx-toggle-corridor-const")?.addEventListener("click", async () => {
                this.hide();
                await ControlCenterUI.toggleCorridorConstruction(corridor.id);
            });
            this.el.querySelector(".js-ctx-delete-corridor")?.addEventListener("click", async () => {
                this.hide();
                await ApiClient.deleteTransferCorridor(corridor.id);
                NetworkStore.removeTransferCorridor(corridor.id);
                SchematicMapEngine.renderCorridors();
                SchematicMapEngine.renderEditHandles();
                showToast("Pasillo de correspondencia eliminado");
            });
        },

        renderTrackMenu(clientX, clientY, lineCode, s1Id, s2Id, svgX = null, svgY = null) {
            const st1 = NetworkStore.stationsById.get(s1Id);
            const st2 = NetworkStore.stationsById.get(s2Id);
            const s1Name = st1 ? st1.name : "Estación 1";
            const s2Name = st2 ? st2.name : "Estación 2";
            const posX = svgX != null ? Math.round(Number(svgX) * 2) / 2 : 2120;
            const posY = svgY != null ? Math.round(Number(svgY) * 2) / 2 : 1860;

            const html = `
                <div class="context-menu-header">Tramo: Línea ${escapeHtml(lineCode)}</div>
                <div style="padding:3px 12px 6px; font-size:11px; color:#475569;">${escapeHtml(s1Name)} ↔ ${escapeHtml(s2Name)}</div>
                <div class="ctx-divider"></div>
                <button type="button" class="ctx-item js-ctx-create-station-track" data-line-code="${escapeHtml(lineCode)}">
                    <span>＋</span> <span>Crear Estación en esta Línea (Create Station)</span>
                </button>
                <button type="button" class="ctx-item js-ctx-new-segment-here" data-s1="${s1Id}">
                    <span>⚡</span> <span>Conectar Tramo desde ${escapeHtml(s1Name)}</span>
                </button>
                <button type="button" class="ctx-item js-ctx-change-line-color" data-line-code="${escapeHtml(lineCode)}">
                    <span>🎨</span> <span>Cambiar Color de Línea ${escapeHtml(lineCode)}</span>
                </button>
                <button type="button" class="ctx-item js-ctx-straighten-line" data-line-code="${escapeHtml(lineCode)}">
                    <span>⎯</span> <span>Enderezar Trazos Línea (90° / 180°)</span>
                </button>
                ${(NetworkStore.linesByCode.get(lineCode)?.is_circular || lineCode === "A") ? `
                <button type="button" class="ctx-item js-ctx-circularize-line" data-line-code="${escapeHtml(lineCode)}">
                    <span>⭕</span> <span>Forma Circular (Estilo Moscú)</span>
                </button>` : ""}
                <button type="button" class="ctx-item js-ctx-isolate-line" data-line-code="${escapeHtml(lineCode)}">
                    <span>🔍</span> <span>Aislar esta Línea</span>
                </button>
            `;

            this.show(clientX, clientY, html);
            this.el.querySelector(".js-ctx-create-station-track")?.addEventListener("click", () => {
                this.hide();
                VisualEditorTools.openNewStationModal(posX, posY, lineCode, { s1Id, s2Id });
            });
            this.el.querySelector(".js-ctx-change-line-color")?.addEventListener("click", () => {
                this.hide();
                ControlCenterUI.switchRightTab("editor");
                document.querySelector('.ed-subtab[data-edtab="line"]')?.click();
                ControlCenterUI.loadLineIntoEditor(lineCode);
                document.getElementById("editLineColorPicker")?.click();
            });
            this.el.querySelector(".js-ctx-straighten-line")?.addEventListener("click", async () => {
                this.hide();
                await ControlCenterUI.straightenLineTracks(lineCode);
            });
            this.el.querySelector(".js-ctx-circularize-line")?.addEventListener("click", async () => {
                this.hide();
                await ControlCenterUI.circularizeLine(lineCode);
            });
            this.el.querySelector(".js-ctx-isolate-line")?.addEventListener("click", () => {
                this.hide();
                NetworkStore.isolatedLineCode = (NetworkStore.isolatedLineCode === lineCode) ? null : lineCode;
                ControlCenterUI.renderLinesDirectory();
                SchematicMapEngine.renderTracksAndStations();
            });
            this.el.querySelector(".js-ctx-new-segment-here")?.addEventListener("click", () => {
                this.hide();
                VisualEditorTools.setTool("connect_segment");
                VisualEditorTools.handleStationClickForSegment(s1Id);
            });
        },

        renderCanvasMenu(clientX, clientY, svgX, svgY) {
            const posX = Math.round(Number(svgX) * 2) / 2;
            const posY = Math.round(Number(svgY) * 2) / 2;

            const html = `
                <div class="context-menu-header">Mapa (${posX.toFixed(1)}, ${posY.toFixed(1)})</div>
                <button type="button" class="ctx-item js-ctx-add-station">
                    <span>＋</span> <span>Crear Estación Aquí (Create Station)</span>
                </button>
                <button type="button" class="ctx-item js-ctx-create-line">
                    <span>＋</span> <span>Crear Línea Nueva</span>
                </button>
                <button type="button" class="ctx-item js-ctx-connect-segment-empty">
                    <span>⚡</span> <span>Conectar Tramo entre Estaciones</span>
                </button>
                <button type="button" class="ctx-item js-ctx-corr-empty">
                    <span>⇄</span> <span>Crear Correspondencia Manual</span>
                </button>
                <div class="ctx-divider"></div>
                <button type="button" class="ctx-item js-ctx-straighten">
                    <span>⎯</span> <span>Enderezar Trazos (90° / 180°)</span>
                </button>
                <button type="button" class="ctx-item js-ctx-center-view">
                    <span>↺</span> <span>Centrar Vista</span>
                </button>
            `;

            this.show(clientX, clientY, html);
            this.bindCanvasMenuEvents(posX, posY);
        },

        bindCanvasMenuEvents(posX, posY) {
            this.el.querySelector(".js-ctx-add-station")?.addEventListener("click", () => {
                this.hide();
                VisualEditorTools.openNewStationModal(posX, posY);
            });

            this.el.querySelector(".js-ctx-create-line")?.addEventListener("click", () => {
                this.hide();
                VisualEditorTools.openNewLineModal();
            });

            this.el.querySelector(".js-ctx-connect-segment-empty")?.addEventListener("click", () => {
                this.hide();
                VisualEditorTools.setTool("connect_segment");
            });

            this.el.querySelector(".js-ctx-corr-empty")?.addEventListener("click", () => {
                this.hide();
                VisualEditorTools.openCorrespondenceModal();
            });

            this.el.querySelector(".js-ctx-straighten")?.addEventListener("click", async () => {
                this.hide();
                const curLine = NetworkStore.isolatedLineCode || document.getElementById("editLineSelect")?.value;
                if (!curLine) {
                    showToast("Selecciona o aísla una línea para enderezar sus trazos a 90° o 180°");
                    return;
                }
                await ControlCenterUI.straightenLineTracks(curLine);
            });

            this.el.querySelector(".js-ctx-center-view")?.addEventListener("click", () => {
                this.hide();
                SchematicMapEngine.resetView();
            });
        }
    };

    const MAX_INFRA_TRANSITIONS_PER_LINE = 10;
    const INFRA_DEFAULT_DEPTHS = {
        superficial: 0.0,
        subterraneo: -12.0,
        tunel_profundo: -35.0,
        elevado: 9.5
    };

    function countLineInfraTransitions(line, overrideBranch = null, overrideInfras = null) {
        if (!line || !Array.isArray(line.stops)) return 0;
        const branches = new Map();
        for (const s of line.stops) {
            const b = s.branch || "main";
            if (!branches.has(b)) branches.set(b, []);
            branches.get(b).push(s);
        }
        let total = 0;
        for (const [bName, bStops] of branches.entries()) {
            const n = bStops.length;
            if (n < 2) continue;
            const isCirc = Boolean(line.is_circular && bName === "main");
            const limit = isCirc ? n : (n - 1);
            const infras = [];
            for (let i = 0; i < limit; i++) {
                const val = (overrideBranch === bName && Array.isArray(overrideInfras) && overrideInfras[i] != null)
                    ? overrideInfras[i]
                    : (bStops[i].segment_infrastructure || "subterraneo");
                infras.push(val);
            }
            for (let i = 0; i < infras.length - 1; i++) {
                if (infras[i] !== infras[i + 1]) total++;
            }
            if (isCirc && infras.length > 1 && infras[infras.length - 1] !== infras[0]) {
                total++;
            }
        }
        return total;
    }

    function computeLineInfraStretches(line, branchName = "main") {
        if (!line || !Array.isArray(line.stops)) return [];
        const bStops = line.stops.filter(s => (s.branch || "main") === branchName);
        const n = bStops.length;
        if (n < 2) return [];
        const isCirc = Boolean(line.is_circular && branchName === "main");
        const limit = isCirc ? n : (n - 1);
        const stretches = [];
        let cur = null;
        for (let i = 0; i < limit; i++) {
            const s1 = bStops[i];
            const s2 = bStops[(i + 1) % n];
            const st1 = NetworkStore.stationsById.get(normStationId(s1.station_id)) || s1;
            const st2 = NetworkStore.stationsById.get(normStationId(s2.station_id)) || s2;
            const method = s1.segment_infrastructure || "subterraneo";
            const name1 = st1.name || s1.station_name || `#${s1.station_id}`;
            const name2 = st2.name || s2.station_name || `#${s2.station_id}`;
            if (cur && cur.infrastructure === method) {
                cur.endIndex = (isCirc && i === limit - 1) ? 0 : (i + 1);
                cur.toIndex = i + 1;
                cur.toStationName = name2;
                cur.segmentCount += 1;
            } else {
                if (cur) stretches.push(cur);
                cur = {
                    startIndex: i,
                    endIndex: (isCirc && i === limit - 1) ? 0 : (i + 1),
                    toIndex: i + 1,
                    fromStationName: name1,
                    toStationName: name2,
                    infrastructure: method,
                    segmentCount: 1
                };
            }
        }
        if (cur) stretches.push(cur);
        return stretches;
    }

    // Colores técnicos para el modo "Ingeniería de Tramo"
    const INFRA_COLORS = {
        subterraneo: "#3b82f6",
        tunel_profundo: "#8b5cf6",
        superficial: "#22c55e",
        elevado: "#f59e0b"
    };

    const INFRA_NAMES = {
        subterraneo: "Subterráneo (Cajón Cortar y Cubrir)",
        tunel_profundo: "Túnel Profundo (Escudo TBM + Lumbreras)",
        superficial: "Superficial (Derecho de Vía Confinado)",
        elevado: "Viaducto Elevado (Estructura Prefabricada)"
    };

    const STATUS_NAMES = {
        operational: "En Operación Comercial",
        construction: "En Construcción",
        closed_permanent: "Cerrada Permanentemente (Conflicto Territorial)",
        expansion_planned: "Ampliación Pendiente / Futura Correspondencia"
    };

    // Catálogo oficial de los 6 Tags con Iconos de Equipamiento Urbano a un costado de la estación
    const STATION_ICON_TAGS = [
        {
            id: "aeropuerto",
            label: "Aeropuerto",
            bg: "#0284C7",
            svgPath: '<path d="M8 2.1l1.1 3.7 4.4 2v1.5l-4.4-.9v3.2l1.6 1.1v1.2L8 13.1l-2.7.8v-1.2l1.6-1.1V8.4l-4.4.9V7.8l4.4-2L8 2.1z" fill="#FFFFFF"/>'
        },
        {
            id: "parque",
            label: "Parque",
            bg: "#15803D",
            svgPath: '<path d="M8 2.2c2.1 0 3.7 1.6 3.7 3.5 0 .6-.2 1.2-.5 1.7.8.5 1.3 1.3 1.3 2.3 0 1.5-1.3 2.7-3 2.7h-.7v2.2H7.2v-2.2h-.7c-1.7 0-3-1.2-3-2.7 0-1 .5-1.8 1.3-2.3-.3-.5-.5-1.1-.5-1.7 0-1.9 1.6-3.5 3.7-3.5z" fill="#FFFFFF"/>'
        },
        {
            id: "terminal",
            label: "Terminal",
            bg: "#1E293B",
            svgPath: '<path d="M4.2 2.5h7.6c1 0 1.7.8 1.7 1.8v6.5c0 .9-.7 1.6-1.5 1.7l1.3 1.8h-1.7l-1.2-1.7H5.6l-1.2 1.7H2.7L4 12.5c-.8-.1-1.5-.8-1.5-1.7V4.3c0-1 .7-1.8 1.7-1.8zm.4 2.1v3.2h6.8V4.6H4.6zm1 6.2a.9.9 0 1 0 0-1.8.9.9 0 0 0 0 1.8zm4.8 0a.9.9 0 1 0 0-1.8.9.9 0 0 0 0 1.8z" fill="#FFFFFF"/>'
        },
        {
            id: "centro_modal",
            label: "Centro Modal",
            bg: "#6D28D9",
            svgPath: '<path d="M8 2.2l2.6 2.5H8.8v2.5h2.5V5.4L13.8 8l-2.5 2.6V8.8H8.8v2.5h1.8L8 13.8l-2.6-2.5h1.8V8.8H4.7v1.8L2.2 8l2.5-2.6v1.8h2.5V4.7H5.4L8 2.2z" fill="#FFFFFF"/>'
        },
        {
            id: "zona_cultural",
            label: "Zona Cultural",
            bg: "#B45309",
            svgPath: '<path d="M8 2.2l5.6 2.8v1.2H2.4V5L8 2.2zm-4.2 5h1.5v4.4H3.8V7.2zm3.4 0h1.6v4.4H7.2V7.2zm3.5 0h1.5v4.4h-1.5V7.2zM2.4 12.4h11.2v1.4H2.4v-1.4z" fill="#FFFFFF"/>'
        },
        {
            id: "escuela",
            label: "Escuela",
            bg: "#BE123C",
            svgPath: '<path d="M8 2.6l6 2.9-6 2.9-4.7-2.3v3.5H2.1V5.5L8 2.6zm-3.3 5.1L8 9.3l3.3-1.6v2.7c0 1.3-1.5 2.4-3.3 2.4s-3.3-1.1-3.3-2.4V7.7z" fill="#FFFFFF"/>'
        }
    ];

    const STATION_ICON_TAGS_MAP = new Map(STATION_ICON_TAGS.map(t => [t.id, t]));

    function renderInlineTagShieldSvg(tagDef, px = 16) {
        return `<svg width="${px}" height="${px}" viewBox="0 0 16 16" aria-hidden="true" style="display:block;flex-shrink:0;"><rect x="0" y="0" width="16" height="16" rx="3.6" fill="${tagDef.bg}"/>${tagDef.svgPath}</svg>`;
    }

    const LINE_COLOR_PRESETS = [
        "#0052FF", "#E11D48", "#16A34A", "#F59E0B",
        "#7C3AED", "#EC4899", "#06B6D4", "#EA580C",
        "#65A30D", "#4F46E5", "#92400E", "#475569"
    ];

    function normalizeHexColor(raw) {
        if (raw == null) return null;
        let s = String(raw).trim();
        if (!s) return null;
        if (!s.startsWith("#")) s = `#${s}`;
        if (/^#[0-9a-fA-F]{3}$/.test(s)) {
            s = "#" + s.slice(1).split("").map(c => c + c).join("");
        }
        if (!/^#[0-9a-fA-F]{6}$/.test(s)) return null;
        return s.toUpperCase();
    }

    function getBadgeTextColor(hexColor, fallback = "#FFFFFF") {
        if (!hexColor || typeof hexColor !== "string" || !hexColor.startsWith("#") || hexColor.length < 7) {
            return fallback;
        }
        const r = parseInt(hexColor.slice(1, 3), 16) / 255;
        const g = parseInt(hexColor.slice(3, 5), 16) / 255;
        const b = parseInt(hexColor.slice(5, 7), 16) / 255;
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return lum > 0.66 ? "#182026" : "#FFFFFF";
    }

    // =========================================================================
    // 2. MOTOR INTELIGENTE DE SIMULACIÓN DE TRENES Y BRT (TRACK-LOCKED · CBTC/SAE)
    // =========================================================================
    const TrainSimulationEngine = {
        trains: [],
        trainsById: new Map(),
        svgTrainElements: new Map(),
        geoTrainMarkers: new Map(),
        extraTrainsByLine: new Map(),
        routesByKey: new Map(),
        routesByLine: new Map(),
        _fleetInitialized: false,
        _isSyncingTracks: false,
        lastFrameTime: typeof performance !== "undefined" ? performance.now() : 0,
        eventCounter: 0,

        PX_PER_KMH_SEC: 0.052,
        MAX_SUBSTEP_SEC: 0.12,
        MAX_SUBSTEPS_PER_FRAME: 12,
        WHEELBASE_HALF_PX: 11.0,
        MIN_AHEAD_DIST_PX: 0.5,

        logicalToLatLng(x, y) {
            return {
                lat: 19.420000 + ((1860.0 - y) / 54.0) / 111.195080,
                lng: -99.140000 + ((x - 2120.0) / 54.0) / 104.868820
            };
        },

        isEdgeDrivable(s1, s2, st1, st2, isTestCorridor) {
            if (!s1 || !s2 || !st1 || !st2) return false;
            const x1 = Number(st1.x), y1 = Number(st1.y);
            const x2 = Number(st2.x), y2 = Number(st2.y);
            if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
                return false;
            }
            if (String(normStationId(s1.station_id)) === String(normStationId(s2.station_id))) {
                return false;
            }
            if (isTestCorridor) return true;
            return (
                s1.segment_status === "operational" &&
                s2.segment_status === "operational" &&
                st1.operational_status !== "closed_permanent" &&
                st2.operational_status !== "closed_permanent"
            );
        },

        buildCompiledEdgeGeometry(line, branchName, s1, s2, origIndex, circularRingGeom, sharedEdgeMap, branchStops = null, ringAGeom = null) {
            const fromId = normStationId(s1.station_id);
            const toId = normStationId(s2.station_id);
            const st1 = NetworkStore.stationsById.get(fromId) || s1;
            const st2 = NetworkStore.stationsById.get(toId) || s2;
            const x1 = Number(st1.x), y1 = Number(st1.y);
            const x2 = Number(st2.x), y2 = Number(st2.y);

            const hasMap = typeof SchematicMapEngine !== "undefined";
            const visible = hasMap && typeof SchematicMapEngine.isLineVisible === "function"
                ? SchematicMapEngine.isLineVisible(line)
                : true;
            const matchesInfra = hasMap && typeof SchematicMapEngine.isSegmentMatchingInfraFilter === "function"
                ? SchematicMapEngine.isSegmentMatchingInfraFilter(s1)
                : true;

            const concentricPts = (hasMap && branchStops && ringAGeom && typeof SchematicMapEngine.getSegmentConcentricArcPoints === "function")
                ? SchematicMapEngine.getSegmentConcentricArcPoints(line, branchName, branchStops, origIndex, ringAGeom)
                : null;
            const wps = concentricPts ? [] : sanitizeWaypoints(s1.waypoints);
            const dScale = Math.max(0.01, NetworkStore.distanceScale || 1.0);
            const widthScale = NetworkStore.trackWidthScale || 1.0;
            const isBrt = line.network_type === "bus_articulado";
            const isFeeder = line.line_subtype === "alimentadora" && line.code !== "A";
            const baseWidth = (line.code === "A" ? 21.0 : (isBrt ? 13.4 : (isFeeder ? 13.0 : 15.2))) * widthScale;

            let offX = 0;
            let offY = 0;
            let usedSharedOffset = false;
            let sharedLayout = null;

            if (!concentricPts && visible && matchesInfra && hasMap) {
                const edgeKey = typeof SchematicMapEngine.canonicalEdgeKey === "function"
                    ? SchematicMapEngine.canonicalEdgeKey(fromId, toId)
                    : `${String(fromId) <= String(toId) ? fromId : toId}:${String(fromId) <= String(toId) ? toId : fromId}`;
                if (sharedEdgeMap && typeof SchematicMapEngine.resolveSharedEdgeLayout === "function") {
                    sharedLayout = SchematicMapEngine.resolveSharedEdgeLayout(
                        sharedEdgeMap, edgeKey, line, branchName, origIndex, s1, s2, wps, widthScale, baseWidth
                    );
                }
                if (!sharedLayout && typeof SchematicMapEngine.getExplicitMetroBrtSplit === "function") {
                    const expSplit = SchematicMapEngine.getExplicitMetroBrtSplit(line, branchName, s1, s2);
                    if (expSplit) {
                        const combinedWidth = (expSplit.metroLine.code === "A" ? 21.0 : 16.0) * widthScale;
                        const halfW = combinedWidth / 2;
                        const metroSide = expSplit.swapSides ? 1 : -1;
                        const mySide = isBrt ? -metroSide : metroSide;
                        const signedOff = mySide * (halfW / 2);
                        sharedLayout = {
                            isMetroBrtSplit: true,
                            offset: signedOff,
                            radialOffset: signedOff
                        };
                    }
                }
                if (sharedLayout) {
                    usedSharedOffset = true;
                    const latOffLogical = sharedLayout.offset / dScale;
                    const dx = x2 - x1;
                    const dy = y2 - y1;
                    const len = Math.hypot(dx, dy) || 1;
                    offX = (-dy / len) * latOffLogical;
                    offY = (dx / len) * latOffLogical;
                }
            }

            const baseSeg = {
                fromStop: s1,
                toStop: s2,
                fromStationId: fromId,
                toStationId: toId,
                origIndex,
                segmentStatus: s1.segment_status || "operational",
                segmentInfrastructure: s1.segment_infrastructure || "subterraneo",
                usedSharedOffset
            };

            if (circularRingGeom && wps.length === 0 && !concentricPts && (!usedSharedOffset || sharedLayout?.isMetroBrtSplit)) {
                const chordLen = Math.hypot(x2 - x1, y2 - y1);
                if (chordLen > 0.5 && chordLen <= circularRingGeom.R * 1.999) {
                    const ang1 = Math.atan2(y1 - circularRingGeom.cy, x1 - circularRingGeom.cx);
                    const ang2 = Math.atan2(y2 - circularRingGeom.cy, x2 - circularRingGeom.cx);
                    const delta = circularRingGeom.sweep === 1
                        ? ((ang2 - ang1 + Math.PI * 2) % (Math.PI * 2))
                        : ((ang1 - ang2 + Math.PI * 2) % (Math.PI * 2));
                    if (delta > 0.001 && delta < Math.PI * 1.95) {
                        const dAng = circularRingGeom.sweep === 1 ? delta : -delta;
                        const radialShift = sharedLayout?.isMetroBrtSplit ? (sharedLayout.radialOffset / dScale) : 0;
                        const effectiveR = Math.max(10, circularRingGeom.R + radialShift);
                        const r1 = Math.hypot(x1 - circularRingGeom.cx, y1 - circularRingGeom.cy) + radialShift;
                        const r2 = Math.hypot(x2 - circularRingGeom.cx, y2 - circularRingGeom.cy) + radialShift;
                        return {
                            ...baseSeg,
                            kind: "arc",
                            cx: circularRingGeom.cx,
                            cy: circularRingGeom.cy,
                            R: effectiveR,
                            a1: ang1,
                            dAng,
                            r1,
                            r2,
                            lengthPx: Math.max(1.0, Math.abs(dAng) * effectiveR)
                        };
                    }
                }
            }

            let rawPts;
            if (concentricPts) {
                rawPts = concentricPts.map(pt => [pt[0], pt[1]]);
            } else {
                const basePts = [[x1, y1], ...wps.map(wp => [wp[0], wp[1]]), [x2, y2]];
                if (sharedLayout && typeof SchematicMapEngine.offsetPolylinePoints === "function") {
                    rawPts = SchematicMapEngine.offsetPolylinePoints(basePts, sharedLayout.offset / dScale);
                } else {
                    rawPts = basePts.map(pt => [pt[0] + offX, pt[1] + offY]);
                }
            }

            const pts = [rawPts[0]];
            for (let k = 1; k < rawPts.length; k++) {
                const prev = pts[pts.length - 1];
                const cur = rawPts[k];
                if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) >= 0.01 || k === rawPts.length - 1) {
                    pts.push(cur);
                }
            }
            if (pts.length < 2) pts.push([x2 + offX, y2 + offY]);

            const cumLens = [0];
            let totalLen = 0;
            for (let k = 0; k < pts.length - 1; k++) {
                const d = Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]);
                totalLen += d;
                cumLens.push(totalLen);
            }

            return {
                ...baseSeg,
                kind: "polyline",
                points: pts,
                cumLens,
                lengthPx: Math.max(0.5, totalLen)
            };
        },

        createCompiledTrackRoute(line, branchName, runIdx, edges, isCircular, isTestCorridor) {
            const segments = [];
            const stopDistances = [0];
            let acc = 0;
            for (const edge of edges) {
                const seg = { ...edge, startDist: acc, endDist: acc + edge.lengthPx };
                segments.push(seg);
                acc = seg.endDist;
                if (!isCircular || segments.length < edges.length) {
                    stopDistances.push(acc);
                }
            }
            const stops = isCircular
                ? edges.map(e => e.fromStop)
                : [edges[0].fromStop, ...edges.map(e => e.toStop)];

            return {
                key: `${line.code}|${branchName}|${runIdx}`,
                lineCode: String(line.code),
                branchName,
                runIdx,
                networkType: line.network_type,
                isCircular,
                isTestCorridor,
                stops,
                segments,
                stopDistances,
                hasPremiumStops: stops.some(s => Boolean(s && s.is_premium_stop)),
                totalLengthPx: Math.max(1.0, acc)
            };
        },

        compileTrackRoutes(sharedEdgeMap = null) {
            const activeSharedMap = sharedEdgeMap
                || (typeof SchematicMapEngine !== "undefined" && SchematicMapEngine._lastSharedEdgeMap)
                || (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.computeSharedEdgeMap === "function"
                    ? SchematicMapEngine.computeSharedEdgeMap()
                    : null);
            const ringAGeom = (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.getLineARingGeometry === "function")
                ? SchematicMapEngine.getLineARingGeometry()
                : null;

            const nextByKey = new Map();
            const nextByLine = new Map();

            for (const line of (NetworkStore.lines || [])) {
                if (!line || line.status === "suspended") continue;
                const code = String(line.code);
                const branches = new Map();
                for (const stop of (line.stops || [])) {
                    const bKey = stop.branch || "main";
                    if (!branches.has(bKey)) branches.set(bKey, []);
                    branches.get(bKey).push(stop);
                }

                const lineRoutes = [];
                for (const [branchName, rawStops] of branches.entries()) {
                    const n = rawStops.length;
                    if (n < 2) continue;
                    const isCircularBranch = Boolean(line.is_circular && branchName === "main");
                    const isTestCorridor = (code === "S5" && !rawStops.some(s => s.segment_status === "operational"));
                    const circularRingGeom = (isCircularBranch && typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.detectCircularRingGeometry === "function")
                        ? SchematicMapEngine.detectCircularRingGeometry(line, rawStops)
                        : null;

                    const limit = isCircularBranch ? n : n - 1;
                    const evaluated = [];
                    for (let i = 0; i < limit; i++) {
                        const s1 = rawStops[i];
                        const s2 = rawStops[(i + 1) % n];
                        const st1 = NetworkStore.stationsById.get(normStationId(s1.station_id));
                        const st2 = NetworkStore.stationsById.get(normStationId(s2.station_id));
                        const drivable = this.isEdgeDrivable(s1, s2, st1, st2, isTestCorridor);
                        evaluated.push({ s1, s2, origIndex: i, drivable });
                    }

                    let runIdx = 0;
                    if (isCircularBranch) {
                        const firstGap = evaluated.findIndex(e => !e.drivable);
                        if (firstGap === -1) {
                            const edges = evaluated.map(e =>
                                this.buildCompiledEdgeGeometry(line, branchName, e.s1, e.s2, e.origIndex, circularRingGeom, activeSharedMap, rawStops, ringAGeom)
                            );
                            const route = this.createCompiledTrackRoute(line, branchName, runIdx++, edges, true, isTestCorridor);
                            nextByKey.set(route.key, route);
                            lineRoutes.push(route);
                        } else {
                            // Anillo con cierre/obra parcial: dividir en tramos operativos contiguos sin cruzar huecos
                            let currentRun = [];
                            for (let k = 1; k <= n; k++) {
                                const e = evaluated[(firstGap + k) % n];
                                if (e.drivable) {
                                    currentRun.push(this.buildCompiledEdgeGeometry(line, branchName, e.s1, e.s2, e.origIndex, circularRingGeom, activeSharedMap, rawStops, ringAGeom));
                                } else if (currentRun.length > 0) {
                                    const route = this.createCompiledTrackRoute(line, branchName, runIdx++, currentRun, false, isTestCorridor);
                                    nextByKey.set(route.key, route);
                                    lineRoutes.push(route);
                                    currentRun = [];
                                }
                            }
                            if (currentRun.length > 0) {
                                const route = this.createCompiledTrackRoute(line, branchName, runIdx++, currentRun, false, isTestCorridor);
                                nextByKey.set(route.key, route);
                                lineRoutes.push(route);
                            }
                        }
                    } else {
                        let currentRun = [];
                        for (const e of evaluated) {
                            if (e.drivable) {
                                currentRun.push(this.buildCompiledEdgeGeometry(line, branchName, e.s1, e.s2, e.origIndex, null, activeSharedMap, rawStops, ringAGeom));
                            } else if (currentRun.length > 0) {
                                const route = this.createCompiledTrackRoute(line, branchName, runIdx++, currentRun, false, isTestCorridor);
                                nextByKey.set(route.key, route);
                                lineRoutes.push(route);
                                currentRun = [];
                            }
                        }
                        if (currentRun.length > 0) {
                            const route = this.createCompiledTrackRoute(line, branchName, runIdx++, currentRun, false, isTestCorridor);
                            nextByKey.set(route.key, route);
                            lineRoutes.push(route);
                        }
                    }
                }
                if (lineRoutes.length > 0) {
                    nextByLine.set(code, lineRoutes);
                }
            }

            this.routesByKey = nextByKey;
            this.routesByLine = nextByLine;
            return nextByKey;
        },

        wrapDistance(route, d) {
            const L = route.totalLengthPx;
            if (!(L > 0)) return 0;
            if (route.isCircular) {
                const mod = d % L;
                return mod < 0 ? mod + L : mod;
            }
            return Math.max(0, Math.min(L, d));
        },

        findSegmentAtDistance(route, d) {
            const segs = route.segments;
            const n = segs.length;
            if (n === 0) return null;
            const dist = this.wrapDistance(route, d);

            let lo = 0, hi = n - 1;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (dist > segs[mid].endDist) lo = mid + 1;
                else hi = mid;
            }
            const seg = segs[lo];
            const localDist = Math.max(0, Math.min(seg.lengthPx, dist - seg.startDist));
            const localT = seg.lengthPx > 0.001 ? Math.max(0, Math.min(1, localDist / seg.lengthPx)) : 0;
            return { seg, segIdx: lo, localDist, localT };
        },

        sampleRoutePoint(route, d) {
            const found = this.findSegmentAtDistance(route, d);
            if (!found) return null;
            const { seg, segIdx, localDist, localT } = found;

            if (seg.kind === "arc") {
                const theta = seg.a1 + seg.dAng * localT;
                const r = seg.r1 + (seg.r2 - seg.r1) * localT;
                return {
                    x: seg.cx + r * Math.cos(theta),
                    y: seg.cy + r * Math.sin(theta),
                    theta,
                    seg,
                    segIdx,
                    localT
                };
            }

            const pts = seg.points;
            const cumLens = seg.cumLens;
            let k = 0;
            while (k < cumLens.length - 2 && localDist > cumLens[k + 1]) {
                k++;
            }
            const baseLen = cumLens[k];
            const subLen = cumLens[k + 1] - baseLen;
            const subT = subLen > 0.001 ? Math.max(0, Math.min(1, (localDist - baseLen) / subLen)) : 0;
            const px = pts[k][0] + (pts[k + 1][0] - pts[k][0]) * subT;
            const py = pts[k][1] + (pts[k + 1][1] - pts[k][1]) * subT;
            return {
                x: px,
                y: py,
                subDx: pts[k + 1][0] - pts[k][0],
                subDy: pts[k + 1][1] - pts[k][1],
                seg,
                segIdx,
                localT
            };
        },

        sampleRoutePose(route, distancePx, direction) {
            const dir = direction >= 0 ? 1 : -1;
            const center = this.sampleRoutePoint(route, distancePx);
            if (!center) return null;
            const { seg, segIdx, localT } = center;
            let angleDeg = 0;

            if (seg.kind === "arc") {
                const tSign = seg.dAng >= 0 ? 1 : -1;
                const tx = dir * (-tSign * Math.sin(center.theta));
                const ty = dir * (tSign * Math.cos(center.theta));
                angleDeg = Math.atan2(ty, tx) * (180 / Math.PI);
            } else {
                const halfWb = Math.min(this.WHEELBASE_HALF_PX, route.totalLengthPx * 0.15);
                const pBack = this.sampleRoutePoint(route, distancePx - dir * halfWb);
                const pFront = this.sampleRoutePoint(route, distancePx + dir * halfWb);
                const dx = pFront && pBack ? (pFront.x - pBack.x) : (dir * (center.subDx || 0));
                const dy = pFront && pBack ? (pFront.y - pBack.y) : (dir * (center.subDy || 0));
                if (Math.hypot(dx, dy) > 0.05) {
                    angleDeg = Math.atan2(dy, dx) * (180 / Math.PI);
                } else {
                    angleDeg = Math.atan2(dir * (center.subDy || 0), dir * (center.subDx || 1)) * (180 / Math.PI);
                }
            }

            const geo = this.logicalToLatLng(center.x, center.y);
            return {
                x: center.x,
                y: center.y,
                lat: geo.lat,
                lng: geo.lng,
                angleDeg,
                seg,
                segIdx,
                localT
            };
        },

        syncTrainDerivedFromRoute(train, route) {
            if (!train || !route) return;
            train.distancePx = this.wrapDistance(route, train.distancePx);
            train.routeLengthPx = route.totalLengthPx;
            train.routeStops = route.stops;
            train.isCircular = route.isCircular;
            train.branch = route.branchName;

            const pose = this.sampleRoutePose(route, train.distancePx, train.direction);
            if (!pose) return;

            train.x = pose.x;
            train.y = pose.y;
            train.lat = pose.lat;
            train.lng = pose.lng;
            train.angleDeg = pose.angleDeg;
            train.activeSegmentIndex = pose.segIdx;

            const nStops = route.stops.length;
            if (train.direction >= 0) {
                train.currentStopIndex = pose.segIdx;
                train.segmentProgress = pose.localT;
            } else {
                train.currentStopIndex = route.isCircular
                    ? (pose.segIdx + 1) % nStops
                    : Math.min(nStops - 1, pose.segIdx + 1);
                train.segmentProgress = 1.0 - pose.localT;
            }
        },

        getServiceTier(train) {
            if (train.isPremium) return "premium";
            if (train.serviceType === "Prueba en Obra") return "test";
            return train.networkType === "bus_articulado" ? "brt" : "metro";
        },

        getExtraTrainCount(lineCode) {
            return Number(this.extraTrainsByLine.get(String(lineCode)) || 0);
        },

        selectPreferredRouteForLine(lineCode) {
            const routes = this.routesByLine.get(String(lineCode));
            if (!routes || routes.length === 0) return null;
            const mainRoutes = routes.filter(r => r.branchName === "main");
            const pool = mainRoutes.length > 0 ? mainRoutes : routes;
            return pool.reduce((best, r) => (r.totalLengthPx > best.totalLengthPx ? r : best), pool[0]);
        },

        findLargestHeadwayGapDistance(route, dir, serviceTier) {
            const L = route.totalLengthPx;
            const peers = this.trains
                .filter(t => t.routeKey === route.key && t.direction === dir && t.serviceTier === serviceTier)
                .map(t => t.distancePx)
                .sort((a, b) => a - b);

            if (peers.length === 0) {
                return route.isCircular ? (L * 0.5) : (L * (dir === 1 ? 0.25 : 0.75));
            }
            if (route.isCircular) {
                let bestGap = -1;
                let bestMid = 0;
                for (let i = 0; i < peers.length; i++) {
                    const a = peers[i];
                    const b = i + 1 < peers.length ? peers[i + 1] : peers[0] + L;
                    const gap = b - a;
                    if (gap > bestGap) {
                        bestGap = gap;
                        bestMid = (a + gap * 0.5) % L;
                    }
                }
                return bestMid;
            }

            const spanPts = [0, ...peers, L];
            let bestGap = -1;
            let bestMid = L * 0.5;
            for (let i = 0; i < spanPts.length - 1; i++) {
                const gap = spanPts[i + 1] - spanPts[i];
                if (gap > bestGap) {
                    bestGap = gap;
                    bestMid = spanPts[i] + gap * 0.5;
                }
            }
            return Math.max(0.05 * L, Math.min(0.95 * L, bestMid));
        },

        createUnitOnRoute(route, { id, line, branchName, dir, distancePx, isPremium = false, isReinforcement = false, serviceType, occupancyPct, status }) {
            const dist = this.wrapDistance(route, distancePx);
            const cruiseKmh = isPremium ? (line.premium_speed_kmh || 100.0) : (line.max_speed_kmh || 50.0);
            const isBrt = line.network_type === "bus_articulado";
            const unit = {
                id,
                lineCode: String(line.code),
                lineName: isReinforcement ? `${line.name} (Refuerzo)` : (isPremium ? "Línea A (Servicio Premium)" : line.name),
                networkType: line.network_type,
                branch: branchName,
                routeKey: route.key,
                routeLengthPx: route.totalLengthPx,
                serviceTier: isPremium ? "premium" : (serviceType === "Prueba en Obra" ? "test" : (isBrt ? "brt" : "metro")),
                serviceType: serviceType || (isReinforcement ? "Refuerzo en Vacío (PCCO)" : (isPremium ? "Premium (20 paradas · 300s)" : "Ordinario")),
                isPremium,
                isReinforcement,
                color: line.color,
                textColor: isPremium ? "#ffffff" : line.text_color,
                routeStops: route.stops,
                currentStopIndex: 0,
                activeSegmentIndex: 0,
                segmentProgress: 0,
                distancePx: dist,
                direction: dir >= 0 ? 1 : -1,
                isCircular: route.isCircular,
                dwellRemainingSec: 0,
                headwayHeldAtStop: false,
                lastArrivedStopIdx: -1,
                speedPxSec: cruiseKmh * this.PX_PER_KMH_SEC * 0.85,
                status: status || (isReinforcement ? "Refuerzo en vía" : (isPremium ? "Servicio Expreso Premium" : "En tránsito")),
                occupancyPct: occupancyPct ?? Math.min(98, Math.max(18, line.current_occupancy_pct || 60)),
                x: 0,
                y: 0,
                lat: 0,
                lng: 0,
                angleDeg: 0,
                currentSpeedKmh: Math.round(cruiseKmh * 0.85)
            };
            this.syncTrainDerivedFromRoute(unit, route);
            return unit;
        },

        spawnBaseUnitsForRoute(route, line) {
            const spawned = [];
            if (!route || !line || route.stops.length < 2) return spawned;

            const freq = Math.max(60, line.frequency_seconds || 180);
            let numUnits = Math.max(2, Math.min(18, Math.round((route.stops.length * 42) / freq)));
            if (route.lineCode === "A" && route.branchName === "main" && route.isCircular) {
                numUnits = 16;
            } else if (route.lineCode === "A" && route.branchName === "main") {
                numUnits = Math.max(2, Math.round((route.stops.length / 124) * 16));
            }
            if (route.isTestCorridor) numUnits = 2;

            const unitPrefix = line.network_type === "bus_articulado" ? "BRT" : "M";
            const runTag = route.runIdx > 0 ? `T${route.runIdx + 1}-` : "";
            const branchTag = route.branchName === "main" ? "" : `${route.branchName}-`;

            const fwdTotal = Math.ceil(numUnits / 2);
            const revTotal = Math.floor(numUnits / 2);
            let fwdCount = 0;
            let revCount = 0;

            for (let i = 0; i < numUnits; i++) {
                const dir = (i % 2 === 0) ? 1 : -1;
                const slot = dir === 1 ? fwdCount++ : revCount++;
                const slotTotal = Math.max(1, dir === 1 ? fwdTotal : revTotal);
                const frac = route.isCircular
                    ? ((slot + (dir === -1 ? 0.5 : 0)) / slotTotal)
                    : ((slot + 0.5) / slotTotal) * 0.86 + 0.07;

                const trainId = `${unitPrefix}-${line.code}-${branchTag}${runTag}${101 + i}`;
                if (this.trainsById.has(trainId)) continue;

                const unit = this.createUnitOnRoute(route, {
                    id: trainId,
                    line,
                    branchName: route.branchName,
                    dir,
                    distancePx: frac * route.totalLengthPx,
                    isPremium: false,
                    isReinforcement: false,
                    serviceType: route.isTestCorridor ? "Prueba en Obra" : "Ordinario",
                    occupancyPct: Math.min(98, Math.max(18, (line.current_occupancy_pct || 60) + ((i * 11) % 24) - 12))
                });
                spawned.push(unit);
            }

            // Flota del Servicio Expreso Premium en Línea A (recorre toda la vía circular, para solo en is_premium_stop)
            if (route.lineCode === "A" && route.branchName === "main" && route.hasPremiumStops) {
                const numPremium = route.isCircular ? 8 : Math.max(2, Math.round((route.stops.length / 124) * 8));
                const premFwdTotal = Math.ceil(numPremium / 2);
                const premRevTotal = Math.floor(numPremium / 2);
                let pf = 0, pr = 0;
                for (let p = 0; p < numPremium; p++) {
                    const dir = (p % 2 === 0) ? 1 : -1;
                    const slot = dir === 1 ? pf++ : pr++;
                    const slotTotal = Math.max(1, dir === 1 ? premFwdTotal : premRevTotal);
                    const frac = route.isCircular
                        ? ((slot + (dir === -1 ? 0.35 : 0.15)) / slotTotal)
                        : ((slot + 0.5) / slotTotal) * 0.84 + 0.08;
                    const trainId = `EXP-A-${route.runIdx > 0 ? `T${route.runIdx + 1}-` : ""}${201 + p}`;
                    if (this.trainsById.has(trainId)) continue;

                    const prem = this.createUnitOnRoute(route, {
                        id: trainId,
                        line,
                        branchName: "premium_loop",
                        dir,
                        distancePx: frac * route.totalLengthPx,
                        isPremium: true,
                        isReinforcement: false,
                        serviceType: "Premium (20 paradas · 300s)",
                        occupancyPct: 54 + (p * 5) % 25
                    });
                    spawned.push(prem);
                }
            }
            return spawned;
        },

        dispatchExtraTrains(lineCode, count = 1, { rebuildDom = true } = {}) {
            const code = String(lineCode);
            const ln = NetworkStore.linesByCode.get(code);
            if (!ln || ln.status === "suspended") return 0;

            if (this.routesByLine.size === 0) {
                this.compileTrackRoutes();
            }
            const route = this.selectPreferredRouteForLine(code);
            if (!route || route.stops.length < 2) return 0;

            const currentExtra = this.getExtraTrainCount(code);
            const addAmt = Math.max(0, Math.min(8 - currentExtra, Math.round(Number(count) || 1)));
            if (addAmt <= 0) return 0;

            const unitPrefix = ln.network_type === "bus_articulado" ? "BRT-REF" : "REF";
            const serviceTier = ln.network_type === "bus_articulado" ? "brt" : "metro";
            let added = 0;
            for (let k = 0; k < addAmt; k++) {
                const idxSeq = currentExtra + k + 1;
                const trainId = `${unitPrefix}-${code}-${300 + idxSeq}`;
                if (this.trainsById.has(trainId)) continue;
                const dir = (idxSeq % 2 === 0) ? 1 : -1;
                const distPx = this.findLargestHeadwayGapDistance(route, dir, serviceTier);
                const trainObj = this.createUnitOnRoute(route, {
                    id: trainId,
                    line: ln,
                    branchName: route.branchName,
                    dir,
                    distancePx: distPx,
                    isPremium: false,
                    isReinforcement: true,
                    serviceType: "Refuerzo en Vacío (PCCO)",
                    occupancyPct: 24,
                    status: "Refuerzo en vía"
                });
                this.trains.push(trainObj);
                this.trainsById.set(trainObj.id, trainObj);
                added++;
            }

            if (added > 0) {
                this.extraTrainsByLine.set(code, currentExtra + added);
                const kpiEl = typeof document !== "undefined" ? document.getElementById("kpiActiveTrains") : null;
                if (kpiEl) kpiEl.textContent = String(this.trains.length);
                if (rebuildDom && typeof SchematicMapEngine !== "undefined") {
                    SchematicMapEngine.buildTrainNodes();
                    if (NetworkStore.viewMode === "geo" && typeof GeoMapEngine !== "undefined") {
                        GeoMapEngine.renderGeoNetwork();
                    }
                }
            }
            return added;
        },

        recallExtraTrains(lineCode, count = null, { rebuildDom = true } = {}) {
            const code = String(lineCode);
            const cur = this.getExtraTrainCount(code);
            if (cur <= 0) return 0;
            const toRemove = count === null ? cur : Math.min(cur, Math.max(0, Math.round(Number(count) || 0)));
            if (toRemove <= 0) return 0;

            let removed = 0;
            for (let i = this.trains.length - 1; i >= 0 && removed < toRemove; i--) {
                const tr = this.trains[i];
                if (tr.lineCode === code && tr.isReinforcement) {
                    this.trainsById.delete(tr.id);
                    this.trains.splice(i, 1);
                    removed++;
                }
            }
            if (removed > 0) {
                const remaining = Math.max(0, cur - removed);
                if (remaining === 0) this.extraTrainsByLine.delete(code);
                else this.extraTrainsByLine.set(code, remaining);
                const kpiEl = typeof document !== "undefined" ? document.getElementById("kpiActiveTrains") : null;
                if (kpiEl) kpiEl.textContent = String(this.trains.length);
                if (rebuildDom && typeof SchematicMapEngine !== "undefined") {
                    SchematicMapEngine.buildTrainNodes();
                    if (NetworkStore.viewMode === "geo" && typeof GeoMapEngine !== "undefined") {
                        GeoMapEngine.renderGeoNetwork();
                    }
                }
            }
            return removed;
        },

        buildFleet() {
            this.trains = [];
            this.trainsById.clear();
            this._fleetInitialized = true;

            this.compileTrackRoutes();

            for (const line of (NetworkStore.lines || [])) {
                if (!line || line.status === "suspended") continue;
                const lineRoutes = this.routesByLine.get(String(line.code)) || [];
                for (const route of lineRoutes) {
                    const units = this.spawnBaseUnitsForRoute(route, line);
                    for (const unit of units) {
                        this.trains.push(unit);
                        this.trainsById.set(unit.id, unit);
                    }
                }
            }

            const kpiEl = typeof document !== "undefined" ? document.getElementById("kpiActiveTrains") : null;
            if (kpiEl) kpiEl.textContent = String(this.trains.length);

            for (const [lCode, extraCnt] of Array.from(this.extraTrainsByLine.entries())) {
                if (extraCnt > 0) {
                    this.extraTrainsByLine.set(lCode, 0);
                    this.dispatchExtraTrains(lCode, extraCnt, { rebuildDom: false });
                }
            }
        },

        syncWithRenderedTracks(sharedEdgeMap = null, { isDragging = false } = {}) {
            if (this._isSyncingTracks) return;
            this._isSyncingTracks = true;
            try {
                this.compileTrackRoutes(sharedEdgeMap);
                if (!this._fleetInitialized && this.trains.length === 0) return;

                let fleetCompositionChanged = false;
                const coveredRouteKeys = new Set();

                for (let i = this.trains.length - 1; i >= 0; i--) {
                    const tr = this.trains[i];
                    const line = NetworkStore.linesByCode.get(tr.lineCode);
                    if (!line || line.status === "suspended") {
                        if (!isDragging) {
                            this.trainsById.delete(tr.id);
                            this.trains.splice(i, 1);
                            fleetCompositionChanged = true;
                        }
                        continue;
                    }

                    let route = tr.routeKey ? this.routesByKey.get(tr.routeKey) : null;
                    if (!route) {
                        const candidates = this.routesByLine.get(tr.lineCode) || [];
                        const sameBranch = candidates.filter(r =>
                            r.branchName === (tr.isPremium ? "main" : (tr.branch || "main"))
                        );
                        route = sameBranch[0] || candidates[0] || null;
                    }

                    if (!route) {
                        if (!isDragging) {
                            this.trainsById.delete(tr.id);
                            this.trains.splice(i, 1);
                            fleetCompositionChanged = true;
                        }
                        continue;
                    }

                    const oldLen = tr.routeLengthPx || route.totalLengthPx || 1;
                    const ratio = oldLen > 0 ? Math.max(0, Math.min(1, (tr.distancePx || 0) / oldLen)) : 0;
                    if (tr.routeKey !== route.key || Math.abs(oldLen - route.totalLengthPx) > 1.0) {
                        tr.lastArrivedStopIdx = -1;
                    }
                    tr.routeKey = route.key;
                    tr.distancePx = this.wrapDistance(route, ratio * route.totalLengthPx);
                    tr.color = line.color;
                    tr.textColor = tr.isPremium ? "#ffffff" : line.text_color;
                    coveredRouteKeys.add(route.key);
                    this.syncTrainDerivedFromRoute(tr, route);
                }

                if (!isDragging) {
                    for (const line of (NetworkStore.lines || [])) {
                        if (!line || line.status === "suspended") continue;
                        const lineRoutes = this.routesByLine.get(String(line.code)) || [];
                        for (const route of lineRoutes) {
                            if (!coveredRouteKeys.has(route.key)) {
                                const units = this.spawnBaseUnitsForRoute(route, line);
                                for (const u of units) {
                                    this.trains.push(u);
                                    this.trainsById.set(u.id, u);
                                    fleetCompositionChanged = true;
                                }
                            }
                        }
                    }
                }

                const kpiEl = typeof document !== "undefined" ? document.getElementById("kpiActiveTrains") : null;
                if (kpiEl) kpiEl.textContent = String(this.trains.length);

                if (fleetCompositionChanged && typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.buildTrainNodes === "function") {
                    SchematicMapEngine.buildTrainNodes();
                } else if (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.syncTrainsDOM === "function") {
                    SchematicMapEngine.syncTrainsDOM();
                }
            } finally {
                this._isSyncingTracks = false;
            }
        },

        getNextStopIndex(train) {
            const n = train.routeStops ? train.routeStops.length : 0;
            if (n < 2) return 0;
            if (train.isCircular) {
                return (train.currentStopIndex + train.direction + n) % n;
            }
            const next = train.currentStopIndex + train.direction;
            if (next >= n) return n - 2;
            if (next < 0) return 1;
            return next;
        },

        updateTrainPositionGeometry(train) {
            if (!train) return;
            const route = train.routeKey ? this.routesByKey.get(train.routeKey) : null;
            if (route && Number.isFinite(train.distancePx)) {
                this.syncTrainDerivedFromRoute(train, route);
                return;
            }

            const stops = train.routeStops;
            if (!stops || stops.length < 2) return;
            const s1 = stops[train.currentStopIndex];
            const nextIdx = this.getNextStopIndex(train);
            const s2 = stops[nextIdx];
            if (!s1 || !s2) return;

            const st1 = NetworkStore.stationsById.get(normStationId(s1.station_id)) || s1;
            const st2 = NetworkStore.stationsById.get(normStationId(s2.station_id)) || s2;
            const wpsFwd = sanitizeWaypoints(s1.waypoints);
            const wpsRev = sanitizeWaypoints(s2.waypoints);
            const hasWaypoints = train.direction === 1 ? wpsFwd.length > 0 : wpsRev.length > 0;
            const ringGeom = (train.isCircular && !hasWaypoints && typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.detectCircularRingGeometry === "function")
                ? SchematicMapEngine.detectCircularRingGeometry({ code: train.lineCode, is_circular: true }, stops)
                : null;

            const t = Math.max(0, Math.min(1, train.segmentProgress || 0));
            const dir = train.direction >= 0 ? 1 : -1;
            let px = Number(st1.x) || 0, py = Number(st1.y) || 0, ang = 0;

            if (ringGeom) {
                const a1 = Math.atan2(st1.y - ringGeom.cy, st1.x - ringGeom.cx);
                const a2 = Math.atan2(st2.y - ringGeom.cy, st2.x - ringGeom.cx);
                let dAng = a2 - a1;
                while (dAng > Math.PI) dAng -= Math.PI * 2;
                while (dAng <= -Math.PI) dAng += Math.PI * 2;
                const theta = a1 + dAng * t;
                px = ringGeom.cx + ringGeom.R * Math.cos(theta);
                py = ringGeom.cy + ringGeom.R * Math.sin(theta);
                const tSign = (dAng >= 0 ? 1 : -1) * dir;
                ang = Math.atan2(tSign * Math.cos(theta), -tSign * Math.sin(theta)) * (180 / Math.PI);
            } else {
                const pts = train.direction === 1
                    ? [[st1.x, st1.y], ...wpsFwd, [st2.x, st2.y]]
                    : [[st1.x, st1.y], ...[...wpsRev].reverse(), [st2.x, st2.y]];

                let totalLen = 0;
                const segLens = [];
                for (let k = 0; k < pts.length - 1; k++) {
                    const d = Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]);
                    segLens.push(d);
                    totalLen += d;
                }

                let targetDist = totalLen * t;
                for (let k = 0; k < segLens.length; k++) {
                    const len = segLens[k];
                    if (targetDist <= len || k === segLens.length - 1) {
                        const localT = len > 0.001 ? Math.min(1, targetDist / len) : 0;
                        px = pts[k][0] + (pts[k + 1][0] - pts[k][0]) * localT;
                        py = pts[k][1] + (pts[k + 1][1] - pts[k][1]) * localT;
                        ang = Math.atan2(pts[k + 1][1] - pts[k][1], pts[k + 1][0] - pts[k][0]) * (180 / Math.PI);
                        break;
                    }
                    targetDist -= len;
                }
            }

            train.x = px;
            train.y = py;
            const geo = this.logicalToLatLng(px, py);
            train.lat = geo.lat;
            train.lng = geo.lng;
            train.angleDeg = ang;
        },

        isTrainVisibleOnMap(train) {
            if (!train) return false;
            const line = NetworkStore.linesByCode.get(train.lineCode);
            if (!line || line.status === "suspended") return false;
            if (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.isLineVisible === "function") {
                if (!SchematicMapEngine.isLineVisible(line)) return false;
            }
            const route = train.routeKey ? this.routesByKey.get(train.routeKey) : null;
            if (!route || !route.segments || route.segments.length === 0) return false;
            const seg = route.segments[Math.max(0, Math.min(route.segments.length - 1, train.activeSegmentIndex || 0))];
            if (!seg) return false;
            if (typeof SchematicMapEngine !== "undefined" && typeof SchematicMapEngine.isSegmentMatchingInfraFilter === "function") {
                if (!SchematicMapEngine.isSegmentMatchingInfraFilter(seg.fromStop)) return false;
            }
            return true;
        },

        findNextScheduledStop(route, train) {
            const L = route.totalLengthPx;
            const stops = route.stops;
            const stopDists = route.stopDistances;
            const n = stops.length;
            if (n < 2) return null;
            const dir = train.direction >= 0 ? 1 : -1;
            const dNow = this.wrapDistance(route, train.distancePx);
            const requirePremium = Boolean(train.isPremium && route.hasPremiumStops);
            const lastArrIdx = Number.isInteger(train.lastArrivedStopIdx) ? train.lastArrivedStopIdx : -1;

            if (!route.isCircular) {
                if (dir === 1 && dNow >= L - 0.08 && lastArrIdx !== n - 1) {
                    return { stopIdx: n - 1, stop: stops[n - 1], stopDist: stopDists[n - 1], distToStopPx: Math.max(0, stopDists[n - 1] - dNow) };
                }
                if (dir === -1 && dNow <= 0.08 && lastArrIdx !== 0) {
                    return { stopIdx: 0, stop: stops[0], stopDist: stopDists[0], distToStopPx: Math.max(0, dNow - stopDists[0]) };
                }
            }

            let best = null;
            for (let idx = 0; idx < n; idx++) {
                const stp = stops[idx];
                const isTerminal = !route.isCircular && (idx === 0 || idx === n - 1);
                if (requirePremium && !stp.is_premium_stop && !isTerminal) continue;

                const sDist = stopDists[idx];
                let deltaD;
                if (route.isCircular) {
                    const rawDelta = dir === 1
                        ? ((sDist - dNow + L) % L)
                        : ((dNow - sDist + L) % L);
                    if (idx === lastArrIdx && (rawDelta <= 1.5 || rawDelta >= L - 1.5)) continue;
                    if (rawDelta >= L - 0.05) {
                        deltaD = 0;
                    } else {
                        deltaD = rawDelta;
                    }
                } else {
                    deltaD = (sDist - dNow) * dir;
                    if (deltaD < -0.05) continue;
                    if (idx === lastArrIdx && deltaD <= 1.5) continue;
                    if (deltaD < 0) deltaD = 0;
                }

                if (!best || deltaD < best.distToStopPx) {
                    best = { stopIdx: idx, stop: stp, stopDist: sDist, distToStopPx: deltaD };
                }
            }

            if (!best) {
                const fallbackIdx = route.isCircular ? (dir === 1 ? 1 : n - 1) : (dir === 1 ? n - 1 : 0);
                const fallbackDist = stopDists[fallbackIdx];
                const deltaD = route.isCircular
                    ? Math.max(0, dir === 1 ? ((fallbackDist - dNow + L) % L) : ((dNow - fallbackDist + L) % L))
                    : Math.max(0, (fallbackDist - dNow) * dir);
                best = { stopIdx: fallbackIdx, stop: stops[fallbackIdx], stopDist: fallbackDist, distToStopPx: deltaD };
            }
            return best;
        },

        getNextScheduledStopInfo(train) {
            if (!train) return null;
            const route = train.routeKey ? this.routesByKey.get(train.routeKey) : null;
            if (!route) {
                const nextIdx = this.getNextStopIndex(train);
                return {
                    stopIdx: nextIdx,
                    stop: train.routeStops ? train.routeStops[nextIdx] : null,
                    distToStopPx: 50,
                    etaSec: Math.max(2, Math.round((1 - (train.segmentProgress || 0)) * 28))
                };
            }
            const next = this.findNextScheduledStop(route, train);
            if (!next) return null;
            const line = NetworkStore.linesByCode.get(train.lineCode);
            const cruiseKmh = Math.max(18, (train.isPremium ? (line?.premium_speed_kmh || 100) : (line?.max_speed_kmh || 50)) * (train.weatherFactor ?? 1) * (line?.effective_speed_factor ?? 1));
            const etaSec = train.dwellRemainingSec > 0
                ? Math.max(2, Math.round(train.dwellRemainingSec + (next.distToStopPx / (cruiseKmh * this.PX_PER_KMH_SEC))))
                : Math.max(1, Math.round(next.distToStopPx / Math.max(0.5, cruiseKmh * this.PX_PER_KMH_SEC * 0.78)));
            return { ...next, etaSec };
        },

        computeEtaToStation(train, stationId) {
            if (!train) return null;
            const targetId = normStationId(stationId);
            const route = train.routeKey ? this.routesByKey.get(train.routeKey) : null;
            if (!route) return null;

            const idx = route.stops.findIndex(s => String(normStationId(s.station_id)) === String(targetId));
            if (idx === -1) return null;

            const line = NetworkStore.linesByCode.get(train.lineCode);
            const speedMult = Math.max(0.25, NetworkStore.simSpeedMultiplier || 1.0);
            const cruiseKmh = Math.max(18, (train.isPremium ? (line?.premium_speed_kmh || 100) : (line?.max_speed_kmh || 50)) * (train.weatherFactor ?? 1) * (line?.effective_speed_factor ?? 1));
            const speedPx = cruiseKmh * this.PX_PER_KMH_SEC * speedMult;

            const L = route.totalLengthPx;
            const dNow = this.wrapDistance(route, train.distancePx);
            const dTarget = route.stopDistances[idx];
            const dir = train.direction >= 0 ? 1 : -1;

            let distPx;
            if (route.isCircular) {
                distPx = dir === 1 ? ((dTarget - dNow + L) % L) : ((dNow - dTarget + L) % L);
            } else if ((dir === 1 && dTarget >= dNow) || (dir === -1 && dTarget <= dNow)) {
                distPx = Math.abs(dTarget - dNow);
            } else {
                // La estación quedó atrás: debe ir a terminal, invertir marcha y regresar
                const dTerm = dir === 1 ? L : 0;
                distPx = Math.abs(dTerm - dNow) + Math.abs(dTerm - dTarget);
            }

            if (distPx < 1.5 && train.dwellRemainingSec > 0) {
                return 0;
            }
            return Math.max(2, Math.round((train.dwellRemainingSec || 0) + (distPx / Math.max(0.5, speedPx))));
        },

        computeHeadwayGapsByTrain() {
            const groups = new Map();
            for (const train of this.trains) {
                if (!train.routeKey) continue;
                const gKey = `${train.routeKey}|${train.direction >= 0 ? 1 : -1}|${train.serviceTier || "metro"}`;
                if (!groups.has(gKey)) groups.set(gKey, []);
                groups.get(gKey).push(train);
            }

            const gapMap = new Map();
            for (const list of groups.values()) {
                const count = list.length;
                if (count < 2) {
                    if (count === 1) gapMap.set(list[0].id, { gapAheadPx: Infinity, aheadTrain: null, groupSize: 1 });
                    continue;
                }
                const route = this.routesByKey.get(list[0].routeKey);
                if (!route) continue;
                const L = route.totalLengthPx;
                const dir = list[0].direction >= 0 ? 1 : -1;

                list.sort((a, b) => {
                    const diff = (a.distancePx - b.distancePx) * dir;
                    if (Math.abs(diff) >= 0.5) return diff;
                    const dwDiff = (b.dwellRemainingSec || 0) - (a.dwellRemainingSec || 0);
                    if (Math.abs(dwDiff) >= 0.01) return dwDiff;
                    return String(a.id).localeCompare(String(b.id));
                });

                const groupEntries = [];
                for (let i = 0; i < count; i++) {
                    const tr = list[i];
                    let ahead = null;
                    let gap = Infinity;
                    if (i + 1 < count) {
                        ahead = list[i + 1];
                        gap = (ahead.distancePx - tr.distancePx) * dir;
                    } else if (route.isCircular) {
                        ahead = list[0];
                        gap = ((ahead.distancePx - tr.distancePx) * dir + L) % L;
                    }
                    const entry = { gapAheadPx: Math.max(0, gap), aheadTrain: ahead, groupSize: count };
                    gapMap.set(tr.id, entry);
                    groupEntries.push({ tr, entry });
                }

                // Romper eventual interbloqueo mutuo si todas las unidades en anillo quedaron pegadas
                if (route.isCircular && groupEntries.length >= 2 && groupEntries.every(x => x.entry.gapAheadPx <= 36)) {
                    let leader = groupEntries[0];
                    for (const item of groupEntries) {
                        if ((item.tr.dwellRemainingSec || 0) < (leader.tr.dwellRemainingSec || 0)) {
                            leader = item;
                        }
                    }
                    leader.entry.gapAheadPx = Infinity;
                    leader.entry.aheadTrain = null;
                }
            }
            return gapMap;
        },

        stepSubInterval(dt) {
            const gapMap = this.computeHeadwayGapsByTrain();

            for (const train of this.trains) {
                const line = NetworkStore.linesByCode.get(train.lineCode);
                const route = train.routeKey ? this.routesByKey.get(train.routeKey) : null;
                if (!line || line.status === "suspended" || !route) continue;

                const segInfo = this.findSegmentAtDistance(route, train.distancePx);
                const activeSeg = segInfo ? segInfo.seg : route.segments[0];
                const currentInfra = activeSeg?.segmentInfrastructure || "subterraneo";
                const isBrt = train.networkType === "bus_articulado";

                const baseSpeed = train.isPremium
                    ? (line.premium_speed_kmh || 100.0)
                    : (line.max_speed_kmh || 50.0);
                const alertFactor = line.effective_speed_factor ?? 1.0;
                const weatherFactor = (typeof WeatherEngine !== "undefined")
                    ? WeatherEngine.getSpeedFactorForTrain(train, currentInfra)
                    : 1.0;
                const brakingMult = (typeof WeatherEngine !== "undefined")
                    ? WeatherEngine.getBrakingMultiplier(currentInfra)
                    : 1.0;

                train.weatherFactor = weatherFactor;
                train.brakingMultiplier = brakingMult;

                const hwInfo = gapMap.get(train.id) || { gapAheadPx: Infinity, aheadTrain: null, groupSize: 1 };
                const safeGapPx = Math.max(46, Math.min(115, route.totalLengthPx / Math.max(2, hwInfo.groupSize * 2.2)));
                const hardStopGapPx = isBrt ? 30 : 34;

                if (train.dwellRemainingSec > 0) {
                    train.dwellRemainingSec -= dt;
                    train.speedPxSec = 0;
                    train.currentSpeedKmh = 0;
                    train.isBraking = true;
                    train.brakingReason = train.headwayHeldAtStop
                        ? "Regulación de intervalo SAE-BRT en estación"
                        : "Detenido en andén";
                    if (train.dwellRemainingSec <= 0) {
                        if (isBrt && !train.headwayHeldAtStop && hwInfo.gapAheadPx < safeGapPx * 1.15) {
                            train.dwellRemainingSec = Math.min(2.4, ((safeGapPx * 1.15 - hwInfo.gapAheadPx) / safeGapPx) * 2.4);
                            train.headwayHeldAtStop = true;
                            train.status = "Regulación de intervalo SAE-BRT en estación";
                        } else {
                            train.dwellRemainingSec = 0;
                            train.headwayHeldAtStop = false;
                            train.isBraking = false;
                            train.brakingReason = "";
                            train.status = weatherFactor < 0.85
                                ? `Marcha regulada por clima (${Math.round(weatherFactor * 100)}%)`
                                : (alertFactor < 0.85 ? "Marcha regulada PCCO" : (train.isPremium ? "Expreso en vía" : "En tránsito"));
                        }
                    }
                    this.syncTrainDerivedFromRoute(train, route);
                    continue;
                }

                const combinedFactor = Math.max(0.08, alertFactor * weatherFactor);
                const vCruisePx = baseSpeed * combinedFactor * this.PX_PER_KMH_SEC;
                const accelPx = (isBrt ? 22.0 : (train.isPremium ? 18.0 : 16.0)) * this.PX_PER_KMH_SEC;
                const decelPx = ((isBrt ? 24.0 : (train.isPremium ? 19.0 : 18.0)) * this.PX_PER_KMH_SEC) / Math.max(1.0, brakingMult);

                const nextStopTarget = this.findNextScheduledStop(route, train);
                const distToStopPx = nextStopTarget ? nextStopTarget.distToStopPx : Infinity;

                let vBrakePx = Infinity;
                if (Number.isFinite(distToStopPx)) {
                    vBrakePx = Math.sqrt(Math.max(0, 2.0 * decelPx * distToStopPx));
                    if (distToStopPx < 6.0 && vBrakePx < 0.65) {
                        vBrakePx = 0.65;
                    }
                }

                let vHeadwayPx = Infinity;
                let headwayActive = false;
                if (hwInfo.gapAheadPx <= hardStopGapPx) {
                    vHeadwayPx = 0;
                    headwayActive = true;
                } else if (hwInfo.gapAheadPx < safeGapPx) {
                    const ratio = (hwInfo.gapAheadPx - hardStopGapPx) / Math.max(1, safeGapPx - hardStopGapPx);
                    const aheadV = hwInfo.aheadTrain ? (hwInfo.aheadTrain.speedPxSec || 0) : 0;
                    vHeadwayPx = Math.max(0, Math.min(vCruisePx * ratio, aheadV + 0.35));
                    headwayActive = true;
                }

                const targetV = Math.max(0, Math.min(vCruisePx, vBrakePx, vHeadwayPx));
                const curV = Number.isFinite(train.speedPxSec) ? train.speedPxSec : vCruisePx * 0.7;

                let nextV;
                if (curV < targetV) {
                    nextV = Math.min(targetV, curV + accelPx * dt);
                } else {
                    const brakeRate = headwayActive ? decelPx * 1.45 : decelPx * 1.1;
                    nextV = Math.max(targetV, curV - brakeRate * dt);
                }
                train.speedPxSec = nextV;

                const stepDist = nextV * dt;
                if (nextStopTarget && distToStopPx < Infinity && (distToStopPx <= 0.08 || stepDist >= distToStopPx)) {
                    train.distancePx = this.wrapDistance(route, nextStopTarget.stopDist);
                    train.lastArrivedStopIdx = nextStopTarget.stopIdx;
                    train.speedPxSec = 0;
                    train.currentSpeedKmh = 0;
                    train.headwayHeldAtStop = false;
                    train.isBraking = true;
                    this.syncTrainDerivedFromRoute(train, route);

                    const arrivedStop = nextStopTarget.stop;
                    const isLinearTerminal = !route.isCircular && (nextStopTarget.stopIdx === 0 || nextStopTarget.stopIdx === route.stops.length - 1);
                    if (isLinearTerminal) {
                        train.direction = nextStopTarget.stopIdx === 0 ? 1 : -1;
                        this.syncTrainDerivedFromRoute(train, route);
                        this.emitLiveEvent(
                            train,
                            train.direction === -1 ? "Inversión de marcha en terminal" : "Salida despachada desde terminal"
                        );
                    }

                    const baseDwell = isBrt ? 2.4 : (train.isPremium ? 4.2 : 3.0);
                    const transferDwell = arrivedStop?.is_transfer ? 1.0 : 0.0;
                    const terminalDwell = isLinearTerminal ? 0.9 : 0.0;
                    const extraWeatherDwell = (weatherFactor <= 0.55 && (currentInfra === "superficial" || currentInfra === "elevado")) ? 2.2 : 0.0;

                    train.dwellRemainingSec = baseDwell + transferDwell + terminalDwell + extraWeatherDwell;
                    train.brakingReason = extraWeatherDwell > 0
                        ? "Retención segura en andén por clima severo"
                        : "Detenido en andén";
                    train.status = extraWeatherDwell > 0
                        ? "Retención segura en andén por clima severo"
                        : (isBrt ? "Ascenso/descenso en parabús BRT" : "Ascenso/descenso en andén (PSD abiertas)");
                    continue;
                }

                train.distancePx = this.wrapDistance(route, train.distancePx + train.direction * stepDist);
                if (Number.isInteger(train.lastArrivedStopIdx) && train.lastArrivedStopIdx >= 0) {
                    const lastDist = route.stopDistances[train.lastArrivedStopIdx];
                    if (lastDist != null) {
                        const awayPx = route.isCircular
                            ? Math.min(Math.abs(train.distancePx - lastDist), route.totalLengthPx - Math.abs(train.distancePx - lastDist))
                            : Math.abs(train.distancePx - lastDist);
                        if (awayPx > 2.0) {
                            train.lastArrivedStopIdx = -1;
                        }
                    } else {
                        train.lastArrivedStopIdx = -1;
                    }
                }
                train.currentSpeedKmh = Math.round(nextV / this.PX_PER_KMH_SEC);

                const isApproachingStop = vBrakePx <= vCruisePx * 0.92 && Number.isFinite(distToStopPx);
                let isBrakingNow = headwayActive || isApproachingStop;
                let brakingReason = "";

                if (headwayActive) {
                    brakingReason = isBrt
                        ? "Regulación de intervalo SAE-BRT"
                        : `Control CBTC · Distancia segura (${Math.round(hwInfo.gapAheadPx)} u)`;
                } else if (isApproachingStop && nextStopTarget?.stop) {
                    brakingReason = brakingMult > 1.05
                        ? `Frenado anticipado (${Math.round(brakingMult * 100)}%) hacia ${nextStopTarget.stop.station_name}`
                        : `Frenado de aproximación a ${nextStopTarget.stop.station_name}`;
                } else if (weatherFactor < 0.85) {
                    isBrakingNow = true;
                    brakingReason = `Reducción preventiva por ${WeatherEngine.current?.condition_label || "clima"} (${Math.round(weatherFactor * 100)}%)`;
                } else if (alertFactor < 0.85) {
                    isBrakingNow = true;
                    brakingReason = `Regulación PCCO (${Math.round(alertFactor * 100)}%)`;
                }

                train.isBraking = isBrakingNow;
                train.brakingReason = brakingReason;
                if (brakingReason) {
                    train.status = brakingReason;
                } else if (weatherFactor < 0.85) {
                    train.status = `Precaución climática (${Math.round(weatherFactor * 100)}%)`;
                } else if (alertFactor < 0.85) {
                    train.status = "Marcha regulada PCCO";
                } else {
                    train.status = train.isPremium ? "Expreso en vía" : "En tránsito";
                }

                this.syncTrainDerivedFromRoute(train, route);
            }
        },

        step(now) {
            const ts = Number.isFinite(now) ? now : (typeof performance !== "undefined" ? performance.now() : Date.now());
            const rawDt = Math.max(0, Math.min(0.1, (ts - this.lastFrameTime) / 1000.0));
            this.lastFrameTime = ts;

            const speedMult = NetworkStore.simSpeedMultiplier;
            if (speedMult > 0 && rawDt > 0) {
                const totalSimDt = rawDt * speedMult;
                const steps = Math.max(1, Math.min(this.MAX_SUBSTEPS_PER_FRAME, Math.ceil(totalSimDt / this.MAX_SUBSTEP_SEC)));
                const dt = totalSimDt / steps;
                for (let s = 0; s < steps; s++) {
                    this.stepSubInterval(dt);
                }
            }

            // Actualizar posiciones DOM/SVG y marcadores Leaflet sin recrear nodos
            if (typeof SchematicMapEngine !== "undefined") {
                SchematicMapEngine.syncTrainsDOM();
            }
            if (NetworkStore.viewMode === "geo" && typeof GeoMapEngine !== "undefined") {
                GeoMapEngine.syncTrainsGeo();
            }

            // Actualizar panel inspector si hay un tren o estación seleccionados
            if (NetworkStore.selectedTrainId && Math.floor(ts / 350) !== Math.floor((ts - 16) / 350)) {
                ControlCenterUI.renderTrainInspector(NetworkStore.selectedTrainId);
            }
            if (NetworkStore.selectedStationId && Math.floor(ts / 800) !== Math.floor((ts - 16) / 800)) {
                ControlCenterUI.updateStationArrivalsLive(NetworkStore.selectedStationId);
            }

            if (typeof requestAnimationFrame === "function") {
                requestAnimationFrame((t) => this.step(t));
            }
        },

        emitLiveEvent(train, actionText) {
            this.eventCounter++;
            if (this.eventCounter % 7 !== 0) return; // Dosificar el ticker para lectura cómoda
            const stop = train.routeStops && train.routeStops[train.currentStopIndex];
            if (!stop || typeof ControlCenterUI === "undefined" || typeof ControlCenterUI.appendTickerEvent !== "function") return;
            ControlCenterUI.appendTickerEvent(
                train.lineCode,
                train.color,
                `${train.id}: ${actionText} ${stop.station_name}`
            );
        }
    };

    // =========================================================================
    // 3. MOTOR DE MAPA ESQUEMÁTICO VECTORIAL SVG (5520 x 3980 · 54 u. SVG / km)
    // =========================================================================
    const SchematicMapEngine = {
        svg: null,
        viewport: null,
        // Vista inicial centrada en la metrópoli con el anillo de Línea A y el núcleo denso
        viewBox: { x: 80, y: 150, w: 4380, h: 3760 },

        logicalToSvgCoords(x, y) {
            const dScale = NetworkStore.distanceScale || 1.0;
            if (dScale === 1.0) return { x: Number(x) || 0, y: Number(y) || 0 };
            const cx = 2760, cy = 1990;
            return {
                x: cx + ((Number(x) || 0) - cx) * dScale,
                y: cy + ((Number(y) || 0) - cy) * dScale
            };
        },

        svgToLogicalCoords(svgX, svgY) {
            const dScale = NetworkStore.distanceScale || 1.0;
            if (dScale === 1.0) return { x: Number(svgX) || 0, y: Number(svgY) || 0 };
            const cx = 2760, cy = 1990;
            return {
                x: cx + ((Number(svgX) || 0) - cx) / dScale,
                y: cy + ((Number(svgY) || 0) - cy) / dScale
            };
        },
        isPanning: false,
        panStart: { x: 0, y: 0, vx: 0, vy: 0 },
        panBoundingRect: null,
        dragTarget: null, // { type: 'station'|'polygon', id, vertexIdx }
        dragRafId: null,

        init() {
            this.svg = document.getElementById("metroSchematicSvg");
            this.viewport = document.getElementById("schematicViewport");
            this.applyViewBox();
            this.renderGrid();
            this.bindInteractionEvents();
        },

        applyViewBox() {
            if (!this.svg) return;
            const { x, y, w, h } = this.viewBox;
            this.svg.setAttribute("viewBox", `${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)}`);
        },

        scheduleDragRender() {
            if (this.dragRafId) return;
            const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (cb) => setTimeout(cb, 16);
            this.dragRafId = raf(() => {
                this.dragRafId = null;
                if (!this.dragTarget) return;
                if (this.dragTarget.type === "corridor_waypoint") {
                    this.renderCorridors();
                    this.renderEditHandles();
                } else {
                    this.renderTracksAndStations();
                    if (this.dragTarget.type === "waypoint") {
                        this.renderEditHandles();
                    }
                }
            });
        },

        cancelDragRender() {
            if (this.dragRafId) {
                if (typeof cancelAnimationFrame === "function") {
                    cancelAnimationFrame(this.dragRafId);
                } else {
                    clearTimeout(this.dragRafId);
                }
                this.dragRafId = null;
            }
        },

        updateStationSelectionUI(prevId, newId) {
            const stationsLayer = document.getElementById("svgLayerStations");
            if (!stationsLayer) {
                this.renderTracksAndStations();
                return;
            }

            const updateNode = (id, isSelected) => {
                if (!id) return;
                const el = stationsLayer.querySelector(`.svg-station-node[data-station-id="${id}"]`);
                if (!el) return;
                const st = NetworkStore.stationsById.get(id);
                if (!st) return;

                const isClosed = st.operational_status === "closed_permanent";
                const isConst = st.operational_status === "construction";
                const isOrphan = !st.lines || st.lines.length === 0;
                const onlyBrt = !isOrphan && st.lines.every(c => c.startsWith("S"));
                const primaryLine = (!isOrphan && st.lines.length === 1) ? NetworkStore.linesByCode.get(st.lines[0]) : null;

                const radius = isSelected ? 15.0 : (st.is_transfer ? 10.6 : (st.is_premium_stop ? 9.0 : 7.4));
                const stroke = isSelected
                    ? "#0055A4"
                    : (isClosed ? "#9B2C2C" : (isConst ? "#0098D4" : (isOrphan ? "#94a3b8" : (primaryLine ? primaryLine.color : "#182026"))));
                const strokeW = isSelected ? 4.2 : (st.is_transfer ? 3.2 : 2.5);

                if (onlyBrt && el.tagName.toLowerCase() === "rect") {
                    const half = radius * 0.92;
                    el.setAttribute("x", (st.x - half).toFixed(1));
                    el.setAttribute("y", (st.y - half).toFixed(1));
                    el.setAttribute("width", (half * 2).toFixed(1));
                    el.setAttribute("height", (half * 2).toFixed(1));
                } else if (el.tagName.toLowerCase() === "circle") {
                    el.setAttribute("r", radius.toString());
                }
                el.setAttribute("stroke", stroke);
                el.setAttribute("stroke-width", strokeW.toString());
            };

            if (prevId && prevId !== newId) {
                updateNode(prevId, false);
            }
            if (newId) {
                updateNode(newId, true);
            }
        },

        zoomLabelRefreshTimer: null,
        lastLabelZoomW: 4380,

        scheduleZoomLabelRefresh() {
            if (!NetworkStore.showLabels || !this.viewBox) return;
            const ratio = Math.abs(this.viewBox.w - (this.lastLabelZoomW || 4380)) / Math.max(1, this.lastLabelZoomW || 4380);
            if (ratio < 0.18) return;
            if (this.zoomLabelRefreshTimer) clearTimeout(this.zoomLabelRefreshTimer);
            this.zoomLabelRefreshTimer = setTimeout(() => {
                this.zoomLabelRefreshTimer = null;
                this.lastLabelZoomW = this.viewBox.w;
                if (!this.dragTarget) {
                    this.renderLabelsOnly();
                }
            }, 140);
        },

        zoomBy(factor, clientX, clientY) {
            const rect = this.svg.getBoundingClientRect();
            const relX = clientX !== undefined ? (clientX - rect.left) / rect.width : 0.5;
            const relY = clientY !== undefined ? (clientY - rect.top) / rect.height : 0.5;

            const dScale = NetworkStore.distanceScale || 1.0;
            const maxW = 5520 * Math.max(1.5, dScale * 2.2);
            const maxH = 3980 * Math.max(1.5, dScale * 2.2);
            const newW = Math.max(80, Math.min(maxW, this.viewBox.w * factor));
            const newH = Math.max(60, Math.min(maxH, this.viewBox.h * factor));

            this.viewBox.x += (this.viewBox.w - newW) * relX;
            this.viewBox.y += (this.viewBox.h - newH) * relY;
            this.viewBox.w = newW;
            this.viewBox.h = newH;
            this.applyViewBox();
            this.scheduleZoomLabelRefresh();
        },

        flyToBox(x, y, w, h) {
            const start = { ...this.viewBox };
            const startTime = performance.now();
            const duration = 380;
            const animateStep = (now) => {
                const t = Math.min(1, (now - startTime) / duration);
                const ease = 1 - Math.pow(1 - t, 3);
                this.viewBox.x = start.x + (x - start.x) * ease;
                this.viewBox.y = start.y + (y - start.y) * ease;
                this.viewBox.w = start.w + (w - start.w) * ease;
                this.viewBox.h = start.h + (h - start.h) * ease;
                this.applyViewBox();
                if (t < 1) {
                    requestAnimationFrame(animateStep);
                } else {
                    this.scheduleZoomLabelRefresh();
                }
            };
            requestAnimationFrame(animateStep);
        },

        clientToSvgCoords(clientX, clientY) {
            const rect = this.svg.getBoundingClientRect();
            const rx = (clientX - rect.left) / rect.width;
            const ry = (clientY - rect.top) / rect.height;
            return {
                x: this.viewBox.x + rx * this.viewBox.w,
                y: this.viewBox.y + ry * this.viewBox.h
            };
        },

        renderGrid() {
            const g = document.getElementById("svgLayerGrid");
            if (!g) return;
            let html = "";
            const dScale = NetworkStore.distanceScale || 1.0;
            const maxX = Math.max(5520, Math.round(5520 * dScale + 1200));
            const maxY = Math.max(3980, Math.round(3980 * dScale + 1200));
            const startX = Math.min(-1200, Math.round(2760 - (2760 * dScale) - 1200));
            const startY = Math.min(-1200, Math.round(1990 - (1990 * dScale) - 1200));

            for (let x = startX; x <= maxX; x += 270) {
                html += `<line x1="${x}" y1="${startY}" x2="${x}" y2="${maxY}" stroke="var(--grid-stroke)" stroke-width="1" />`;
            }
            for (let y = startY; y <= maxY; y += 270) {
                html += `<line x1="${startX}" y1="${y}" x2="${maxX}" y2="${y}" stroke="var(--grid-stroke)" stroke-width="1" />`;
            }
            g.innerHTML = html;
        },

        isLineVisible(line) {
            if (!line) return false;
            if (NetworkStore.hiddenLines && NetworkStore.hiddenLines.has(line.code)) {
                return false;
            }
            if (NetworkStore.isolatedLineCode && line.code !== NetworkStore.isolatedLineCode) {
                return false;
            }
            if (NetworkStore.networkFilter !== "all" && line.network_type !== NetworkStore.networkFilter) {
                return false;
            }
            return true;
        },

        isSegmentMatchingInfraFilter(stop) {
            const f = NetworkStore.infraFilter;
            if (f === "all") return true;
            if (f === "closed_permanent" || f === "construction") {
                return stop.segment_status === f;
            }
            return stop.segment_infrastructure === f;
        },

        renderAll() {
            this.renderGrid();
            this.renderTracksAndStations();
            this.renderCorridors();
            this.buildTrainNodes();
            this.renderEditHandles();
        },

        computeTerminalBadgeVector(st, line) {
            // Determina el vector unitario exterior hacia donde colocar el icono numérico de terminal (estilo Seoul Metro)
            const branches = new Map();
            for (const sp of line.stops) {
                const bKey = sp.branch || "main";
                if (!branches.has(bKey)) branches.set(bKey, []);
                branches.get(bKey).push(sp);
            }

            for (const [bName, stops] of branches.entries()) {
                const n = stops.length;
                if (n < 2) continue;
                const idx = stops.findIndex(s => s.station_id === st.id);
                if (idx === -1) continue;

                const isCircularMain = Boolean(line.is_circular && bName === "main");
                if (!isCircularMain && idx === 0) {
                    const s0 = stops[0];
                    const s1 = stops[1];
                    const stNext = NetworkStore.stationsById.get(s1.station_id) || s1;
                    const wps = Array.isArray(s0.waypoints) ? s0.waypoints : [];
                    const refPt = wps.length > 0 ? wps[0] : [stNext.x, stNext.y];
                    const dx = st.x - refPt[0];
                    const dy = st.y - refPt[1];
                    const len = Math.hypot(dx, dy) || 1;
                    return { ux: dx / len, uy: dy / len, isEndpoint: true };
                }

                if (!isCircularMain && idx === n - 1) {
                    const prevStop = stops[n - 2];
                    const stPrev = NetworkStore.stationsById.get(prevStop.station_id) || prevStop;
                    const wps = Array.isArray(prevStop.waypoints) ? prevStop.waypoints : [];
                    const refPt = wps.length > 0 ? wps[wps.length - 1] : [stPrev.x, stPrev.y];
                    const dx = st.x - refPt[0];
                    const dy = st.y - refPt[1];
                    const len = Math.hypot(dx, dy) || 1;
                    return { ux: dx / len, uy: dy / len, isEndpoint: true };
                }

                // Estación intermedia o en anillo circular: colocar perpendicularmente hacia el exterior del trazo
                const prevIdx = (idx - 1 + n) % n;
                const nextIdx = (idx + 1) % n;
                const stPrev = NetworkStore.stationsById.get(stops[prevIdx].station_id) || stops[prevIdx];
                const stNext = NetworkStore.stationsById.get(stops[nextIdx].station_id) || stops[nextIdx];
                const tx = stNext.x - stPrev.x;
                const ty = stNext.y - stPrev.y;
                const tLen = Math.hypot(tx, ty) || 1;
                const n1 = [-ty / tLen, tx / tLen];
                const n2 = [ty / tLen, -tx / tLen];
                const outX = st.x - 2120.0;
                const outY = st.y - 1860.0;
                const dot1 = n1[0] * outX + n1[1] * outY;
                const dot2 = n2[0] * outX + n2[1] * outY;
                const chosen = dot1 >= dot2 ? n1 : n2;
                return { ux: chosen[0], uy: chosen[1], isEndpoint: false };
            }

            // Si el usuario asignó manualmente una línea que no pasa por esta estación: colocar a la izquierda
            return { ux: -1, uy: 0, isEndpoint: false };
        },

        buildStationNeighborsCache() {
            const cache = new Map();
            for (const line of NetworkStore.lines) {
                const stops = line.stops || [];
                const n = stops.length;
                for (let i = 0; i < n; i++) {
                    const stId = stops[i].station_id;
                    let entry = cache.get(stId);
                    if (!entry) {
                        entry = { avgDx: 0, avgDy: 0, count: 0, angles: [], seqIndex: i };
                        cache.set(stId, entry);
                    }
                    const st = NetworkStore.stationsById.get(stId);
                    if (!st) continue;
                    if (i > 0) {
                        const pSt = NetworkStore.stationsById.get(stops[i - 1].station_id);
                        if (pSt) {
                            entry.avgDx += Math.abs(st.x - pSt.x);
                            entry.avgDy += Math.abs(st.y - pSt.y);
                            entry.angles.push(Math.atan2(pSt.y - st.y, pSt.x - st.x));
                            entry.count++;
                        }
                    }
                    if (i < n - 1) {
                        const nSt = NetworkStore.stationsById.get(stops[i + 1].station_id);
                        if (nSt) {
                            entry.avgDx += Math.abs(nSt.x - st.x);
                            entry.avgDy += Math.abs(nSt.y - st.y);
                            entry.angles.push(Math.atan2(nSt.y - st.y, nSt.x - st.x));
                            entry.count++;
                        }
                    }
                }
            }
            return cache;
        },

        computeStationLabelPosition(st, radius, hasTopTerminalBadge = false, neighborsCache = null) {
            const sp = this.logicalToSvgCoords(st.x, st.y);
            if (hasTopTerminalBadge) {
                return { x: sp.x, y: sp.y + radius + 15.0, anchor: "middle", angleDeg: 0 };
            }

            let avgDx = 0;
            let avgDy = 0;
            let count = 0;

            if (neighborsCache && neighborsCache.has(st.id)) {
                const entry = neighborsCache.get(st.id);
                avgDx = entry.avgDx;
                avgDy = entry.avgDy;
                count = entry.count;
            } else {
                for (const line of NetworkStore.lines) {
                    const stops = line.stops || [];
                    for (let i = 0; i < stops.length; i++) {
                        if (stops[i].station_id === st.id) {
                            if (i > 0) {
                                const pSt = NetworkStore.stationsById.get(stops[i - 1].station_id);
                                if (pSt) {
                                    avgDx += Math.abs(st.x - pSt.x);
                                    avgDy += Math.abs(st.y - pSt.y);
                                    count++;
                                }
                            }
                            if (i < stops.length - 1) {
                                const nSt = NetworkStore.stationsById.get(stops[i + 1].station_id);
                                if (nSt) {
                                    avgDx += Math.abs(nSt.x - st.x);
                                    avgDy += Math.abs(nSt.y - st.y);
                                    count++;
                                }
                            }
                        }
                    }
                }
            }

            if (count === 0 || (avgDx === 0 && avgDy === 0)) {
                return { x: sp.x, y: sp.y - (radius + 7.0), anchor: "middle", angleDeg: 0 };
            }

            const ratio = avgDy > 0 ? (avgDx / avgDy) : 999;
            if (ratio > 1.8) {
                return { x: sp.x, y: sp.y - (radius + 7.0), anchor: "middle", angleDeg: 0 };
            } else if (ratio < 0.55) {
                return { x: sp.x + radius + 9.0, y: sp.y + 4.0, anchor: "start", angleDeg: 0 };
            } else {
                return { x: sp.x + radius + 7.0, y: sp.y - (radius + 5.0), anchor: "start", angleDeg: 0 };
            }
        },

        splitLabelLines(name, maxLineLen = 17) {
            const clean = String(name || "").trim();
            if (clean.length <= maxLineLen) return [clean];
            const words = clean.split(/\s+/);
            if (words.length < 2) return [clean];
            const mid = Math.ceil(clean.length / 2);
            let bestSplit = 1;
            let bestDiff = Infinity;
            let running = 0;
            for (let i = 0; i < words.length - 1; i++) {
                running += words[i].length + (i > 0 ? 1 : 0);
                const diff = Math.abs(running - mid);
                if (diff < bestDiff) {
                    bestDiff = diff;
                    bestSplit = i + 1;
                }
            }
            const l1 = words.slice(0, bestSplit).join(" ");
            const l2 = words.slice(bestSplit).join(" ");
            return l2 ? [l1, l2] : [l1];
        },

        boxesOverlap(a, b, pad = 3.0) {
            return !(
                (a.x2 + pad) < b.x1 ||
                (a.x1 - pad) > b.x2 ||
                (a.y2 + pad) < b.y1 ||
                (a.y1 - pad) > b.y2
            );
        },

        segmentIntersectsBox(x1, y1, x2, y2, box) {
            const minX = Math.min(x1, x2);
            const maxX = Math.max(x1, x2);
            const minY = Math.min(y1, y2);
            const maxY = Math.max(y1, y2);
            if (maxX < box.x1 || minX > box.x2 || maxY < box.y1 || minY > box.y2) {
                return false;
            }
            const mx = (box.x1 + box.x2) * 0.5;
            const my = (box.y1 + box.y2) * 0.5;
            const halfDiag = Math.hypot(box.x2 - box.x1, box.y2 - box.y1) * 0.42;
            return pointToSegmentDist(mx, my, x1, y1, x2, y2) <= halfDiag;
        },

        buildLabelCandidatesForStation(st, sp, radius, hasTopTerminalBadge, neighborsCache) {
            const entry = neighborsCache ? neighborsCache.get(st.id) : null;
            const avgDx = entry ? entry.avgDx : 0;
            const avgDy = entry ? entry.avgDy : 0;
            const count = entry ? entry.count : 0;
            const ratio = avgDy > 0 ? (avgDx / avgDy) : 999;
            const parity = ((entry ? entry.seqIndex : 0) + Number(st.id || 0)) % 2;
            const isTransfer = Boolean(st.is_transfer || (Array.isArray(st.lines) && st.lines.length > 1));

            const r1 = radius + 9.0;
            const r2 = radius + 19.0;
            const r3 = radius + 30.0;

            const dirs = {
                N:  { dx: 0, dy: -1, anchor: "middle", vAlign: "bottom" },
                S:  { dx: 0, dy: 1, anchor: "middle", vAlign: "top" },
                E:  { dx: 1, dy: 0, anchor: "start", vAlign: "middle" },
                W:  { dx: -1, dy: 0, anchor: "end", vAlign: "middle" },
                NE: { dx: 0.78, dy: -0.78, anchor: "start", vAlign: "bottom" },
                SE: { dx: 0.78, dy: 0.78, anchor: "start", vAlign: "top" },
                NW: { dx: -0.78, dy: -0.78, anchor: "end", vAlign: "bottom" },
                SW: { dx: -0.78, dy: 0.78, anchor: "end", vAlign: "top" },
            };

            let orderedKeys;
            if (hasTopTerminalBadge) {
                orderedKeys = ["S", "SE", "SW", "E", "W", "NE", "NW"];
            } else if (isTransfer && entry && entry.angles.length >= 2) {
                // Ordenar las 8 direcciones por mayor separación angular respecto a los tramos incidentes
                const scored = Object.entries(dirs).map(([key, d]) => {
                    const ang = Math.atan2(d.dy, d.dx);
                    let minAngDiff = Math.PI;
                    for (const incAng of entry.angles) {
                        let diff = Math.abs(ang - incAng);
                        if (diff > Math.PI) diff = 2 * Math.PI - diff;
                        if (diff < minAngDiff) minAngDiff = diff;
                    }
                    return { key, score: minAngDiff };
                });
                scored.sort((a, b) => b.score - a.score);
                orderedKeys = scored.map(s => s.key);
            } else if (count > 0 && ratio > 1.8) {
                // Horizontal: alternar N / S por paridad para no encimar estaciones consecutivas
                orderedKeys = parity === 0
                    ? ["N", "S", "NE", "NW", "SE", "SW", "E", "W"]
                    : ["S", "N", "SE", "SW", "NE", "NW", "E", "W"];
            } else if (count > 0 && ratio < 0.55) {
                // Vertical: alternar E / W por paridad
                orderedKeys = parity === 0
                    ? ["E", "W", "NE", "SE", "NW", "SW", "N", "S"]
                    : ["W", "E", "NW", "SW", "NE", "SE", "N", "S"];
            } else {
                orderedKeys = parity === 0
                    ? ["NE", "SW", "NW", "SE", "N", "S", "E", "W"]
                    : ["SW", "NE", "SE", "NW", "S", "N", "W", "E"];
            }

            const candidates = [];
            const radii = [r1, r2, r3];
            radii.forEach((rad, rIdx) => {
                orderedKeys.forEach((k, kIdx) => {
                    const d = dirs[k];
                    candidates.push({
                        x: sp.x + d.dx * rad,
                        y: sp.y + d.dy * rad,
                        anchor: d.anchor,
                        vAlign: d.vAlign,
                        distFromCenter: rad,
                        prefPenalty: (rIdx * 24) + (kIdx * 3)
                    });
                });
            });
            return candidates;
        },

        computeSmartLabelsHtml(labelItems, obstacles, visibleTrackSegs, neighborsCache) {
            if (!NetworkStore.showLabels || !labelItems || labelItems.length === 0) return "";

            const zoomRatio = 4380 / Math.max(180, this.viewBox?.w || 4380);
            const isCloseZoom = (this.viewBox?.w || 4380) < 2400;
            const placedBoxes = [];
            const gridCellSize = 90;
            const placedGrid = new Map();

            const registerPlaced = (box) => {
                placedBoxes.push(box);
                const gx1 = Math.floor(box.x1 / gridCellSize);
                const gx2 = Math.floor(box.x2 / gridCellSize);
                const gy1 = Math.floor(box.y1 / gridCellSize);
                const gy2 = Math.floor(box.y2 / gridCellSize);
                for (let gx = gx1; gx <= gx2; gx++) {
                    for (let gy = gy1; gy <= gy2; gy++) {
                        const key = `${gx},${gy}`;
                        if (!placedGrid.has(key)) placedGrid.set(key, []);
                        placedGrid.get(key).push(box);
                    }
                }
            };

            const getNearbyPlaced = (box) => {
                const res = new Set();
                const gx1 = Math.floor((box.x1 - 6) / gridCellSize);
                const gx2 = Math.floor((box.x2 + 6) / gridCellSize);
                const gy1 = Math.floor((box.y1 - 6) / gridCellSize);
                const gy2 = Math.floor((box.y2 + 6) / gridCellSize);
                for (let gx = gx1; gx <= gx2; gx++) {
                    for (let gy = gy1; gy <= gy2; gy++) {
                        const bucket = placedGrid.get(`${gx},${gy}`);
                        if (bucket) {
                            for (const b of bucket) res.add(b);
                        }
                    }
                }
                return res;
            };

            // Ordenar por prioridad: seleccionada > terminales / mega-hubs > correspondencias > premium > resto
            const sorted = [...labelItems].sort((a, b) => b.priority - a.priority);
            const skipTrackCheck = Boolean(this.dragTarget) || sorted.length > 350;
            let labelsHtml = "";

            for (const item of sorted) {
                const { st, sp, radius, hasTopTerminalBadge, isTransfer, hasTerm, isSelected } = item;
                const linesCount = Array.isArray(st.lines) ? st.lines.length : 0;
                const fontSize = isSelected ? 12.6 : (hasTerm ? 11.8 : (isTransfer ? (linesCount >= 3 ? 11.4 : 10.8) : 9.6));
                const textLines = this.splitLabelLines(st.name, (isTransfer || isCloseZoom) ? 18 : 22);
                const maxLineChars = Math.max(...textLines.map(t => t.length));
                const boxW = Math.max(32, maxLineChars * fontSize * 0.56 + (isTransfer || hasTerm ? 14 : 8));
                const lineH = fontSize * 1.18;
                const boxH = textLines.length * lineH + 4;

                const candidates = this.buildLabelCandidatesForStation(st, sp, radius, hasTopTerminalBadge, neighborsCache);
                let bestCand = null;
                let bestCost = Infinity;

                for (const cand of candidates) {
                    let x1;
                    if (cand.anchor === "middle") x1 = cand.x - boxW * 0.5;
                    else if (cand.anchor === "start") x1 = cand.x - 3;
                    else x1 = cand.x - boxW + 3;

                    let baseTextY;
                    if (cand.vAlign === "bottom") {
                        baseTextY = cand.y - (textLines.length - 1) * lineH;
                    } else if (cand.vAlign === "top") {
                        baseTextY = cand.y + fontSize;
                    } else {
                        baseTextY = cand.y - ((textLines.length - 1) * lineH) * 0.5 + fontSize * 0.35;
                    }
                    const y1 = baseTextY - fontSize * 0.92;
                    const candBox = { x1, y1, x2: x1 + boxW, y2: y1 + boxH, baseTextY };

                    let cost = cand.prefPenalty;

                    // Penalizar solape con etiquetas ya ubicadas
                    const nearbyLabels = getNearbyPlaced(candBox);
                    for (const pb of nearbyLabels) {
                        if (this.boxesOverlap(candBox, pb, 3.5)) {
                            cost += 1200;
                            break;
                        }
                    }

                    // Penalizar solape con nodos de estación, terminales y tags
                    if (cost < bestCost) {
                        for (const obs of obstacles) {
                            if (obs.stationId === st.id && obs.kind === "node") continue;
                            if (this.boxesOverlap(candBox, obs, 2.5)) {
                                cost += 900;
                                break;
                            }
                        }
                    }

                    // Penalizar cruce sobre trazos de vías
                    if (!skipTrackCheck && cost < bestCost && cost < 900) {
                        for (let sIdx = 0; sIdx < visibleTrackSegs.length; sIdx++) {
                            const seg = visibleTrackSegs[sIdx];
                            if (seg.maxX < candBox.x1 || seg.minX > candBox.x2 || seg.maxY < candBox.y1 || seg.minY > candBox.y2) {
                                continue;
                            }
                            if (this.segmentIntersectsBox(seg.x1, seg.y1, seg.x2, seg.y2, candBox)) {
                                cost += 140;
                                if (cost >= bestCost) break;
                            }
                        }
                    }

                    if (cost < bestCost) {
                        bestCost = cost;
                        bestCand = { ...cand, ...candBox };
                        if (cost <= 6) break; // Hueco totalmente limpio en posición preferida
                    }
                }

                if (!bestCand) continue;
                // En zoom lejano, si no hay espacio libre y no es crítica (seleccionada o terminal), evitar amontonamiento
                if (bestCost >= 900 && !isSelected && !hasTerm && zoomRatio < 1.35) {
                    continue;
                }

                registerPlaced(bestCand);

                const leaderLine = bestCand.distFromCenter > (radius + 17.5)
                    ? `<line x1="${sp.x.toFixed(1)}" y1="${sp.y.toFixed(1)}" x2="${bestCand.x.toFixed(1)}" y2="${(bestCand.y1 + boxH * 0.5).toFixed(1)}" stroke="var(--text-muted)" stroke-opacity="0.42" stroke-width="1" stroke-dasharray="2.5 2.5" pointer-events="none" />`
                    : "";

                const pillBg = (isTransfer || hasTerm || isSelected)
                    ? `<rect x="${(bestCand.x1 - 2).toFixed(1)}" y="${(bestCand.y1 - 1).toFixed(1)}" width="${(boxW + 4).toFixed(1)}" height="${(boxH + 1).toFixed(1)}" rx="4" fill="var(--bg-glass)" stroke="${isSelected ? 'var(--accent-primary)' : 'var(--border-hairline)'}" stroke-width="${isSelected ? '1.3' : '0.8'}" pointer-events="none" />`
                    : "";

                const tspansHtml = textLines.length === 1
                    ? escapeHtml(textLines[0])
                    : textLines.map((lineStr, li) => `<tspan x="${bestCand.x.toFixed(1)}" dy="${li === 0 ? 0 : lineH.toFixed(1)}">${escapeHtml(lineStr)}</tspan>`).join("");

                labelsHtml += `
                    ${leaderLine}
                    ${pillBg}
                    <text x="${bestCand.x.toFixed(1)}" y="${bestCand.baseTextY.toFixed(1)}"
                        font-size="${fontSize}" font-weight="${(isTransfer || hasTerm || isSelected) ? 700 : 600}"
                        fill="var(--text-primary)" ${pillBg ? '' : 'stroke="var(--bg-canvas)" stroke-width="3.6" paint-order="stroke"'}
                        text-anchor="${bestCand.anchor}" pointer-events="none">${tspansHtml}</text>
                `;
            }

            return labelsHtml;
        },

        renderLabelsOnly() {
            const labelsLayer = document.getElementById("svgLayerLabels");
            if (!labelsLayer) return;
            if (!NetworkStore.showLabels) {
                labelsLayer.innerHTML = "";
                return;
            }
            if (!this._lastLabelScene) {
                this.renderTracksAndStations();
                return;
            }
            const { labelItems, obstacles, visibleTrackSegs, neighborsCache } = this._lastLabelScene;
            labelsLayer.innerHTML = this.computeSmartLabelsHtml(labelItems, obstacles, visibleTrackSegs, neighborsCache);
        },

        getStationLineStatus(st, lineCode) {
            if (!st) return "operational";
            if (st.line_statuses && st.line_statuses[lineCode]) {
                return st.line_statuses[lineCode];
            }
            const ln = NetworkStore.linesByCode.get(lineCode);
            if (ln && Array.isArray(ln.stops)) {
                const match = ln.stops.find(s => Number(s.station_id) === Number(st.id));
                if (match && match.segment_status) return match.segment_status;
            }
            return st.operational_status || "operational";
        },

        getStationConstructionSummary(st) {
            const served = Array.isArray(st?.lines) ? st.lines : [];
            const constLines = [];
            const opLines = [];
            for (const c of served) {
                if (this.getStationLineStatus(st, c) === "construction") {
                    constLines.push(c);
                } else {
                    opLines.push(c);
                }
            }
            const isWholeStationConst = st?.operational_status === "construction" || (served.length > 0 && constLines.length === served.length);
            const hasPartialConst = !isWholeStationConst && constLines.length > 0;
            const hasAnyConst = isWholeStationConst || hasPartialConst;
            return { isWholeStationConst, constLines, opLines, hasPartialConst, hasAnyConst };
        },

        computeAutoAlignedCorridorWaypoints(p1, p2, mode = "octilinear") {
            const x1 = Number(p1[0]);
            const y1 = Number(p1[1]);
            const x2 = Number(p2[0]);
            const y2 = Number(p2[1]);
            const dx = x2 - x1;
            const dy = y2 - y1;
            const adx = Math.abs(dx);
            const ady = Math.abs(dy);
            const normMode = String(mode || "octilinear").trim().toLowerCase();
            if (ady < 1.0 || adx < 1.0) return [];
            if (normMode !== "orthogonal" && Math.abs(adx - ady) < 1.0) return [];
            const sx = dx >= 0 ? 1 : -1;
            const sy = dy >= 0 ? 1 : -1;
            if (normMode === "orthogonal") {
                return adx >= ady
                    ? [[Math.round(x2 * 10) / 10, Math.round(y1 * 10) / 10]]
                    : [[Math.round(x1 * 10) / 10, Math.round(y2 * 10) / 10]];
            }
            if (adx >= ady) {
                return [[Math.round((x2 - sx * ady) * 10) / 10, Math.round(y1 * 10) / 10]];
            }
            return [[Math.round(x1 * 10) / 10, Math.round((y2 - sy * adx) * 10) / 10]];
        },

        computePolylineLength(pts) {
            if (!Array.isArray(pts) || pts.length < 2) return 0;
            let total = 0;
            for (let i = 0; i < pts.length - 1; i++) {
                total += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
            }
            return total;
        },

        computePolylineMidpoint(pts) {
            if (!Array.isArray(pts) || pts.length === 0) return [0, 0];
            if (pts.length === 1) return [pts[0][0], pts[0][1]];
            const total = this.computePolylineLength(pts);
            if (total < 0.001) return [pts[0][0], pts[0][1]];
            const half = total / 2;
            let acc = 0;
            for (let i = 0; i < pts.length - 1; i++) {
                const segLen = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
                if (acc + segLen >= half) {
                    const t = segLen > 0.001 ? (half - acc) / segLen : 0;
                    return [
                        pts[i][0] + t * (pts[i + 1][0] - pts[i][0]),
                        pts[i][1] + t * (pts[i + 1][1] - pts[i][1])
                    ];
                }
                acc += segLen;
            }
            return [pts[pts.length - 1][0], pts[pts.length - 1][1]];
        },

        detectCircularRingGeometry(line, stops) {
            if (!line || !line.is_circular || !Array.isArray(stops) || stops.length < 6) {
                return null;
            }
            const pts = [];
            for (const sp of stops) {
                const st = NetworkStore.stationsById.get(normStationId(sp.station_id)) || sp;
                if (st == null || st.x == null || st.y == null) continue;
                pts.push([Number(st.x), Number(st.y)]);
            }
            if (pts.length < 6) return null;

            const fit = fitCircleKasa(pts);
            const cx = fit.cx;
            const cy = fit.cy;
            const avgR = fit.R;
            if (avgR < 40) return null;

            const tolerance = Math.max(8.0, avgR * 0.04);
            for (const [x, y] of pts) {
                if (Math.abs(Math.hypot(x - cx, y - cy) - avgR) > tolerance) {
                    return null;
                }
            }

            let area2 = 0;
            for (let i = 0; i < pts.length; i++) {
                const x1 = pts[i][0] - cx, y1 = pts[i][1] - cy;
                const x2 = pts[(i + 1) % pts.length][0] - cx, y2 = pts[(i + 1) % pts.length][1] - cy;
                area2 += (x1 * y2) - (x2 * y1);
            }
            const sweep = area2 >= 0 ? 1 : 0;
            const svgCenter = this.logicalToSvgCoords(cx, cy);
            const svgR = avgR * (NetworkStore.distanceScale || 1.0);

            return {
                cx,
                cy,
                R: avgR,
                svgCx: svgCenter.x,
                svgCy: svgCenter.y,
                svgR,
                sweep
            };
        },

        canonicalEdgeKey(id1, id2) {
            const a = String(normStationId(id1));
            const b = String(normStationId(id2));
            return a <= b ? `${a}:${b}` : `${b}:${a}`;
        },

        normalizeStationMatchName(name) {
            return String(name || "")
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .toLowerCase()
                .trim();
        },

        getLineARingGeometry() {
            const lineA = NetworkStore.linesByCode.get("A");
            if (!lineA || !Array.isArray(lineA.stops)) return null;
            const mainStops = lineA.stops.filter(s => (s.branch || "main") === "main");
            return this.detectCircularRingGeometry(lineA, mainStops);
        },

        getLine18ConcentricArcSpan(line, stops) {
            if (!line || String(line.code || "").toUpperCase() !== "18" || !Array.isArray(stops) || stops.length < 2) {
                return null;
            }
            const getName = (sp) => {
                const st = NetworkStore.stationsById.get(normStationId(sp.station_id));
                return this.normalizeStationMatchName(st?.name || sp.station_name);
            };
            let emisorIdx = -1;
            let tiberIdx = -1;
            let ojoIdx = -1;
            for (let i = 0; i < stops.length; i++) {
                const nm = getName(stops[i]);
                if (emisorIdx === -1 && nm.includes("tunel emisor")) emisorIdx = i;
                if (tiberIdx === -1 && nm.includes("rio tiber")) tiberIdx = i;
                if (ojoIdx === -1 && nm.includes("ojo de agua")) ojoIdx = i;
            }
            if (tiberIdx === -1) return null;
            const indices = [emisorIdx, tiberIdx, ojoIdx].filter(idx => idx >= 0);
            if (indices.length < 2) return null;
            const startIdx = Math.min(...indices);
            const endIdx = Math.max(...indices);
            return endIdx > startIdx ? { startIdx, endIdx } : null;
        },

        computeConcentricParallelArcPoints(st1, st2, ringA, radialOffsetLogical, side = -1) {
            if (!st1 || !st2 || !ringA || !(ringA.R > 40)) return null;
            const x1 = Number(st1.x), y1 = Number(st1.y);
            const x2 = Number(st2.x), y2 = Number(st2.y);
            if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
                return null;
            }
            const cx = ringA.cx, cy = ringA.cy, R = ringA.R;
            const r1 = Math.hypot(x1 - cx, y1 - cy);
            const r2 = Math.hypot(x2 - cx, y2 - cy);
            if (r1 < R * 0.62 || r1 > R * 1.28 || r2 < R * 0.62 || r2 > R * 1.28) {
                return null;
            }

            const a1 = Math.atan2(y1 - cy, x1 - cx);
            const a2 = Math.atan2(y2 - cy, x2 - cx);
            let dAng = a2 - a1;
            while (dAng > Math.PI) dAng -= Math.PI * 2;
            while (dAng <= -Math.PI) dAng += Math.PI * 2;
            if (Math.abs(dAng) <= 0.01 || Math.abs(dAng) >= Math.PI * 0.95) {
                return null;
            }

            const rParallel = Math.max(40, R + side * Math.abs(radialOffsetLogical || 28));
            const arcLen = Math.abs(dAng) * rParallel;
            const steps = Math.max(18, Math.min(64, Math.ceil(arcLen / 18)));
            const transFrac = Math.min(0.18, Math.max(0.06, 48.0 / Math.max(80.0, arcLen)));
            const smoothstep = (t) => t * t * (3 - 2 * t);

            const pts = [[x1, y1]];
            for (let k = 1; k < steps; k++) {
                const u = k / steps;
                const theta = a1 + dAng * u;
                let r = rParallel;
                if (u < transFrac) {
                    r = r1 + (rParallel - r1) * smoothstep(u / transFrac);
                } else if (u > 1 - transFrac) {
                    r = rParallel + (r2 - rParallel) * smoothstep((u - (1 - transFrac)) / transFrac);
                }
                pts.push([
                    cx + r * Math.cos(theta),
                    cy + r * Math.sin(theta)
                ]);
            }
            pts.push([x2, y2]);
            return pts;
        },

        getSegmentConcentricArcPoints(line, branchName, stops, segIdx, ringA) {
            if (!line || (branchName || "main") !== "main" || !ringA) return null;
            const span = this.getLine18ConcentricArcSpan(line, stops);
            if (!span || segIdx < span.startIdx || segIdx >= span.endIdx) return null;
            const s1 = stops[segIdx];
            const s2 = stops[segIdx + 1];
            if (!s1 || !s2) return null;
            if (sanitizeWaypoints(s1.waypoints).length > 3) return null;

            const st1 = NetworkStore.stationsById.get(normStationId(s1.station_id)) || s1;
            const st2 = NetworkStore.stationsById.get(normStationId(s2.station_id)) || s2;
            const wScale = NetworkStore.trackWidthScale || 1.0;
            const dScale = Math.max(0.01, NetworkStore.distanceScale || 1.0);
            const radialOffsetLogical = Math.max(28.0, (28.5 * wScale) / dScale);
            return this.computeConcentricParallelArcPoints(st1, st2, ringA, radialOffsetLogical, -1);
        },

        canonicalWaypoints(s1Id, s2Id, wps) {
            const clean = sanitizeWaypoints(wps);
            if (clean.length === 0) return [];
            const id1 = String(normStationId(s1Id));
            const id2 = String(normStationId(s2Id));
            return id1 <= id2 ? clean : [...clean].reverse();
        },

        waypointsMatchCanonical(wpsA, wpsB, tol = 4.0) {
            const a = Array.isArray(wpsA) ? wpsA : [];
            const b = Array.isArray(wpsB) ? wpsB : [];
            if (a.length !== b.length) return false;
            for (let k = 0; k < a.length; k++) {
                if (Math.hypot(a[k][0] - b[k][0], a[k][1] - b[k][1]) > tol) return false;
            }
            return true;
        },

        offsetPolylinePoints(pts, offsetDist) {
            if (!Array.isArray(pts) || pts.length < 2 || Math.abs(offsetDist) < 1e-4) {
                return Array.isArray(pts) ? pts.map(p => [p[0], p[1]]) : [];
            }
            const clean = [pts[0]];
            for (let k = 1; k < pts.length; k++) {
                const prev = clean[clean.length - 1];
                if (Math.hypot(pts[k][0] - prev[0], pts[k][1] - prev[1]) >= 1e-3 || k === pts.length - 1) {
                    clean.push(pts[k]);
                }
            }
            const m = clean.length;
            if (m < 2) return pts.map(p => [p[0], p[1]]);
            const normals = [];
            for (let i = 0; i < m - 1; i++) {
                const dx = clean[i + 1][0] - clean[i][0];
                const dy = clean[i + 1][1] - clean[i][1];
                const len = Math.hypot(dx, dy) || 1;
                normals.push([-dy / len, dx / len]);
            }
            const out = [];
            out.push([
                clean[0][0] + normals[0][0] * offsetDist,
                clean[0][1] + normals[0][1] * offsetDist
            ]);
            const maxMiter = 2.2 * Math.abs(offsetDist);
            for (let i = 1; i < m - 1; i++) {
                const n1 = normals[i - 1];
                const n2 = normals[i];
                const dot = n1[0] * n2[0] + n1[1] * n2[1];
                const denom = 1 + dot;
                if (denom > 0.25) {
                    let mx = ((n1[0] + n2[0]) * offsetDist) / denom;
                    let my = ((n1[1] + n2[1]) * offsetDist) / denom;
                    const mLen = Math.hypot(mx, my);
                    if (mLen > maxMiter && mLen > 1e-6) {
                        mx = (mx / mLen) * maxMiter;
                        my = (my / mLen) * maxMiter;
                    }
                    out.push([clean[i][0] + mx, clean[i][1] + my]);
                } else {
                    const ax = n1[0] + n2[0];
                    const ay = n1[1] + n2[1];
                    const alen = Math.hypot(ax, ay) || 1;
                    out.push([
                        clean[i][0] + (ax / alen) * offsetDist,
                        clean[i][1] + (ay / alen) * offsetDist
                    ]);
                }
            }
            out.push([
                clean[m - 1][0] + normals[m - 2][0] * offsetDist,
                clean[m - 1][1] + normals[m - 2][1] * offsetDist
            ]);
            return out;
        },

        offsetCircularArcPath(p1, p2, circularRingGeom, radialOffset = 0) {
            if (!circularRingGeom) return null;
            const chordLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
            const rEff = Math.max(10, circularRingGeom.svgR + (radialOffset || 0));
            if (chordLen <= 0.5 || chordLen > circularRingGeom.svgR * 1.999) return null;
            const ang1 = Math.atan2(p1.y - circularRingGeom.svgCy, p1.x - circularRingGeom.svgCx);
            const ang2 = Math.atan2(p2.y - circularRingGeom.svgCy, p2.x - circularRingGeom.svgCx);
            const delta = circularRingGeom.sweep === 1
                ? ((ang2 - ang1 + Math.PI * 2) % (Math.PI * 2))
                : ((ang1 - ang2 + Math.PI * 2) % (Math.PI * 2));
            if (delta <= 0.001 || delta >= Math.PI * 1.95) return null;
            const largeArc = delta > Math.PI ? 1 : 0;
            const sp1x = circularRingGeom.svgCx + rEff * Math.cos(ang1);
            const sp1y = circularRingGeom.svgCy + rEff * Math.sin(ang1);
            const sp2x = circularRingGeom.svgCx + rEff * Math.cos(ang2);
            const sp2y = circularRingGeom.svgCy + rEff * Math.sin(ang2);
            const rStr = rEff.toFixed(1);
            return {
                d: `M ${sp1x.toFixed(1)} ${sp1y.toFixed(1)} A ${rStr} ${rStr} 0 ${largeArc} ${circularRingGeom.sweep} ${sp2x.toFixed(1)} ${sp2y.toFixed(1)}`,
                ang1,
                delta,
                rEff
            };
        },

        computeSharedEdgeMap() {
            const sharedEdgeMap = new Map();
            for (const line of NetworkStore.lines) {
                if (!this.isLineVisible(line)) continue;
                const branches = new Map();
                for (const stop of (line.stops || [])) {
                    const bKey = stop.branch || "main";
                    if (!branches.has(bKey)) branches.set(bKey, []);
                    branches.get(bKey).push(stop);
                }
                for (const [branchName, stops] of branches.entries()) {
                    const n = stops.length;
                    if (n < 2) continue;
                    const limit = (line.is_circular && branchName === "main") ? n : n - 1;
                    for (let i = 0; i < limit; i++) {
                        const s1 = stops[i];
                        const s2 = stops[(i + 1) % n];
                        if (!this.isSegmentMatchingInfraFilter(s1)) continue;
                        const wps = sanitizeWaypoints(s1.waypoints);
                        const fromId = normStationId(s1.station_id);
                        const toId = normStationId(s2.station_id);
                        const edgeKey = this.canonicalEdgeKey(fromId, toId);
                        if (!sharedEdgeMap.has(edgeKey)) sharedEdgeMap.set(edgeKey, []);
                        sharedEdgeMap.get(edgeKey).push({
                            tag: `${line.code}|${branchName}|${i}`,
                            lineCode: String(line.code),
                            branchName,
                            segIdx: i,
                            networkType: line.network_type || "metro",
                            isBrt: line.network_type === "bus_articulado",
                            fromStationId: fromId,
                            toStationId: toId,
                            canonicalWps: this.canonicalWaypoints(fromId, toId, wps),
                            hasWaypoints: wps.length > 0
                        });
                    }
                }
            }
            return sharedEdgeMap;
        },

        resolveSharedEdgeLayout(sharedEdgeMap, edgeKey, line, branchName, segIdx, s1, s2, wps, widthScale = 1.0, baseWidth = 15.2) {
            if (!sharedEdgeMap || !edgeKey) return null;
            const rawList = sharedEdgeMap.get(edgeKey);
            if (!rawList || rawList.length < 2) return null;
            const myCanonWps = this.canonicalWaypoints(s1.station_id, s2.station_id, wps);
            const group = rawList.filter(e => this.waypointsMatchCanonical(e.canonicalWps, myCanonWps, 4.0));
            if (group.length < 2) return null;

            const segTag = `${line.code}|${branchName}|${segIdx}`;
            const idxInGroup = group.findIndex(e => e.tag === segTag);
            if (idxInGroup < 0) return null;

            const metroEntries = group.filter(e => !e.isBrt);
            const brtEntries = group.filter(e => e.isBrt);

            if (metroEntries.length >= 1 && brtEntries.length >= 1) {
                const refEntry = metroEntries[0];
                const fromId = normStationId(s1.station_id);
                const toId = normStationId(s2.station_id);
                const dirFactor = (fromId === refEntry.fromStationId && toId === refEntry.toStationId) ? 1 : -1;
                const hasLineA = metroEntries.some(e => e.lineCode === "A");
                const combinedWidth = (hasLineA ? 21.0 : 16.0) * widthScale;
                const halfW = combinedWidth / 2;
                const isBrt = line.network_type === "bus_articulado";

                let refOffset;
                let laneWidth;
                if (metroEntries.length === 1 && brtEntries.length === 1) {
                    refOffset = isBrt ? (halfW / 2) : (-halfW / 2);
                    laneWidth = halfW + 0.3 * widthScale;
                } else {
                    const subList = isBrt ? brtEntries : metroEntries;
                    const subIdx = Math.max(0, subList.findIndex(e => e.tag === segTag));
                    const subCount = subList.length;
                    laneWidth = Math.max(4.5 * widthScale, (halfW / subCount) + 0.25 * widthScale);
                    const distFromCenter = ((subIdx + 0.5) / subCount) * halfW;
                    refOffset = (isBrt ? 1 : -1) * distFromCenter;
                }

                return {
                    isMetroBrtSplit: true,
                    offset: refOffset * dirFactor,
                    radialOffset: isBrt ? Math.abs(refOffset) : -Math.abs(refOffset),
                    laneWidth,
                    combinedWidth,
                    halfW,
                    brtStripeWidth: Math.max(1.8, Math.min(2.6, laneWidth * 0.28)) * widthScale,
                    emitCasing: idxInGroup === 0
                };
            }

            if (myCanonWps.length > 0) return null;
            const dirSign = String(normStationId(s1.station_id)) <= String(normStationId(s2.station_id)) ? 1 : -1;
            const offset = dirSign * (idxInGroup - (group.length - 1) / 2) * (baseWidth * 0.52);
            return {
                isMetroBrtSplit: false,
                offset,
                radialOffset: 0,
                laneWidth: baseWidth,
                combinedWidth: baseWidth,
                halfW: baseWidth / 2,
                brtStripeWidth: 3.8 * widthScale,
                emitCasing: true
            };
        },

        getExplicitMetroBrtSplit(line, branchName, s1, s2) {
            const map = line?.custom_geometry?.metro_brt_split_segments;
            if (!map || typeof map !== "object") return null;
            const edgeKey = this.canonicalEdgeKey(s1.station_id, s2.station_id);
            const specificKey = `${branchName || "main"}|${edgeKey}`;
            const entry = map[specificKey] || map[edgeKey];
            if (!entry || !entry.partner_line_code) return null;
            const partnerLine = NetworkStore.linesByCode.get(String(entry.partner_line_code));
            if (!partnerLine) return null;
            const lineIsBrt = line.network_type === "bus_articulado";
            const partnerIsBrt = partnerLine.network_type === "bus_articulado";
            if (lineIsBrt === partnerIsBrt) return null;
            if (!this.isLineVisible(partnerLine)) return null;
            return {
                partnerLine,
                metroLine: lineIsBrt ? partnerLine : line,
                brtLine: lineIsBrt ? line : partnerLine,
                swapSides: Boolean(entry.swap_sides)
            };
        },

        computeCollinearMetroBrtOverlaps(sharedEdgeMap, widthScale = 1.0) {
            const overlapMap = new Map();
            const metroSegs = [];
            const brtSegs = [];
            const ringAGeom = this.getLineARingGeometry();

            for (const line of NetworkStore.lines) {
                if (!this.isLineVisible(line)) continue;
                const isBrt = line.network_type === "bus_articulado";
                const branches = new Map();
                for (const stop of (line.stops || [])) {
                    const bKey = stop.branch || "main";
                    if (!branches.has(bKey)) branches.set(bKey, []);
                    branches.get(bKey).push(stop);
                }
                for (const [branchName, stops] of branches.entries()) {
                    const n = stops.length;
                    if (n < 2) continue;
                    const limit = (line.is_circular && branchName === "main") ? n : n - 1;
                    if (line.is_circular && branchName === "main" && this.detectCircularRingGeometry(line, stops)) continue;
                    for (let i = 0; i < limit; i++) {
                        const s1 = stops[i];
                        const s2 = stops[(i + 1) % n];
                        if (!this.isSegmentMatchingInfraFilter(s1)) continue;
                        if (sanitizeWaypoints(s1.waypoints).length > 0) continue;
                        if (this.getSegmentConcentricArcPoints(line, branchName, stops, i, ringAGeom)) continue;
                        const edgeKey = this.canonicalEdgeKey(s1.station_id, s2.station_id);
                        if (sharedEdgeMap && this.resolveSharedEdgeLayout(sharedEdgeMap, edgeKey, line, branchName, i, s1, s2, [], widthScale)?.isMetroBrtSplit) {
                            continue;
                        }
                        if (this.getExplicitMetroBrtSplit(line, branchName, s1, s2)) continue;
                        const st1 = NetworkStore.stationsById.get(normStationId(s1.station_id)) || s1;
                        const st2 = NetworkStore.stationsById.get(normStationId(s2.station_id)) || s2;
                        const p1 = this.logicalToSvgCoords(st1.x, st1.y);
                        const p2 = this.logicalToSvgCoords(st2.x, st2.y);
                        const dx = p2.x - p1.x;
                        const dy = p2.y - p1.y;
                        const len = Math.hypot(dx, dy);
                        if (len < 10) continue;
                        const segObj = {
                            tag: `${line.code}|${branchName}|${i}`,
                            lineCode: String(line.code),
                            isBrt,
                            x1: p1.x, y1: p1.y,
                            x2: p2.x, y2: p2.y,
                            dx, dy, len,
                            ux: dx / len, uy: dy / len,
                            nx: -dy / len, ny: dx / len
                        };
                        if (isBrt) brtSegs.push(segObj);
                        else metroSegs.push(segObj);
                    }
                }
            }

            if (metroSegs.length === 0 || brtSegs.length === 0) return overlapMap;
            const maxPerp = 6.5 * widthScale;

            const addInterval = (tag, lo, hi, refNx, refNy, combinedWidth, isBrt) => {
                if (hi - lo <= 0.005) return;
                if (!overlapMap.has(tag)) {
                    overlapMap.set(tag, { isBrt, refNx, refNy, combinedWidth, halfW: combinedWidth / 2, intervals: [] });
                }
                const rec = overlapMap.get(tag);
                rec.intervals.push([lo, hi]);
            };

            for (const m of metroSegs) {
                for (const b of brtSegs) {
                    const cosA = Math.abs(m.ux * b.ux + m.uy * b.uy);
                    if (cosA < 0.996) continue;
                    const d1 = Math.abs((b.x1 - m.x1) * m.nx + (b.y1 - m.y1) * m.ny);
                    const d2 = Math.abs((b.x2 - m.x1) * m.nx + (b.y2 - m.y1) * m.ny);
                    if (d1 > maxPerp || d2 > maxPerp) continue;
                    const tm1 = ((b.x1 - m.x1) * m.ux + (b.y1 - m.y1) * m.uy) / m.len;
                    const tm2 = ((b.x2 - m.x1) * m.ux + (b.y2 - m.y1) * m.uy) / m.len;
                    const loM = Math.max(0, Math.min(tm1, tm2));
                    const hiM = Math.min(1, Math.max(tm1, tm2));
                    if ((hiM - loM) * m.len < 10.0) continue;

                    const tb1 = ((m.x1 - b.x1) * b.ux + (m.y1 - b.y1) * b.uy) / b.len;
                    const tb2 = ((m.x2 - b.x1) * b.ux + (m.y2 - b.y1) * b.uy) / b.len;
                    const loB = Math.max(0, Math.min(tb1, tb2));
                    const hiB = Math.min(1, Math.max(tb1, tb2));
                    if ((hiB - loB) * b.len < 10.0) continue;

                    const combinedWidth = (m.lineCode === "A" ? 21.0 : 16.0) * widthScale;
                    addInterval(m.tag, loM, hiM, m.nx, m.ny, combinedWidth, false);
                    addInterval(b.tag, loB, hiB, m.nx, m.ny, combinedWidth, true);
                }
            }

            for (const rec of overlapMap.values()) {
                rec.intervals.sort((a, b) => a[0] - b[0]);
                const merged = [];
                for (const iv of rec.intervals) {
                    if (merged.length === 0 || iv[0] > merged[merged.length - 1][1] + 0.005) {
                        merged.push([iv[0], iv[1]]);
                    } else {
                        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], iv[1]);
                    }
                }
                rec.intervals = merged;
            }
            return overlapMap;
        },

        renderTracksAndStations() {
            const tracksLayer = document.getElementById("svgLayerTracks");
            const trackHitsLayer = document.getElementById("svgLayerTrackHits");
            const stationsLayer = document.getElementById("svgLayerStations");
            const terminalBadgesLayer = document.getElementById("svgLayerTerminalBadges");
            const tagsLayer = document.getElementById("svgLayerStationTags");
            const labelsLayer = document.getElementById("svgLayerLabels");
            if (!tracksLayer || !stationsLayer || !labelsLayer) return;

            let tracksCasingHtml = "";
            let tracksHtml = "";
            let trackHitsHtml = "";
            const visibleStationIds = new Set();
            const widthScale = NetworkStore.trackWidthScale || 1.0;
            const visibleTrackSegs = [];

            // Pre-calcular tramos compartidos por 2+ líneas, solapamientos colineales Metro+BRT y Línea A
            const sharedEdgeMap = this.computeSharedEdgeMap();
            this._lastSharedEdgeMap = sharedEdgeMap;
            const collinearOverlapMap = this.computeCollinearMetroBrtOverlaps(sharedEdgeMap, widthScale);
            const ringAGeom = this.getLineARingGeometry();

            const emitHalfLaneTrack = (geomFn, {
                color,
                laneWidth,
                segOpacity,
                isBrtLane,
                isClosed,
                isConst,
                infra,
                brtStripeWidth
            }) => {
                if (isClosed) {
                    tracksHtml += geomFn(
                        `fill="none" stroke="#F5D0D0" stroke-width="${(laneWidth + 1.4).toFixed(1)}" stroke-opacity="${segOpacity * 0.9}" stroke-linecap="butt" stroke-linejoin="round"`
                    );
                    tracksHtml += geomFn(
                        `fill="none" stroke="#9B2C2C" stroke-width="${(laneWidth * 0.66).toFixed(1)}" stroke-opacity="${segOpacity * 0.85}" stroke-dasharray="11 8" stroke-linecap="butt" stroke-linejoin="round"`
                    );
                } else if (isConst) {
                    tracksHtml += geomFn(
                        `fill="none" stroke="${color}" stroke-width="${laneWidth.toFixed(1)}" stroke-opacity="${segOpacity * 0.88}" stroke-dasharray="16 10" stroke-linecap="butt" stroke-linejoin="round"`
                    );
                } else if (isBrtLane) {
                    tracksHtml += geomFn(
                        `fill="none" stroke="${color}" stroke-width="${laneWidth.toFixed(1)}" stroke-opacity="${segOpacity}" stroke-linecap="butt" stroke-linejoin="round"`
                    );
                    tracksHtml += geomFn(
                        `fill="none" stroke="#FFFFFF" stroke-width="${brtStripeWidth.toFixed(1)}" stroke-opacity="${segOpacity * 0.95}" stroke-dasharray="7 5" stroke-linecap="butt" stroke-linejoin="round"`
                    );
                } else {
                    tracksHtml += geomFn(
                        `fill="none" stroke="${color}" stroke-width="${laneWidth.toFixed(1)}" stroke-opacity="${segOpacity}" stroke-linecap="butt" stroke-linejoin="round"`
                    );
                    if (infra === "superficial") {
                        tracksHtml += geomFn(
                            `fill="none" stroke="#FFFFFF" stroke-width="${(2.0 * widthScale).toFixed(1)}" stroke-opacity="${segOpacity * 0.80}" stroke-dasharray="3.5 7.5" stroke-linejoin="round"`
                        );
                    }
                }
            };

            const emitFullTrack = (geomFn, {
                color,
                baseWidth,
                segOpacity,
                isBrtLane,
                isClosed,
                isConst,
                infra,
                cap = "round"
            }) => {
                if (isClosed) {
                    tracksHtml += geomFn(
                        `fill="none" stroke="#F5D0D0" stroke-width="${(baseWidth + 4.4).toFixed(1)}" stroke-opacity="${segOpacity * 0.9}" stroke-linecap="${cap}" stroke-linejoin="round"`
                    );
                    tracksHtml += geomFn(
                        `fill="none" stroke="#9B2C2C" stroke-width="${(baseWidth * 0.66).toFixed(1)}" stroke-opacity="${segOpacity * 0.85}" stroke-dasharray="11 8" stroke-linecap="${cap}" stroke-linejoin="round"`
                    );
                } else if (isConst) {
                    tracksHtml += geomFn(
                        `fill="none" stroke="${color}" stroke-width="${baseWidth.toFixed(1)}" stroke-opacity="${segOpacity * 0.88}" stroke-dasharray="16 10" stroke-linecap="${cap}" stroke-linejoin="round"`
                    );
                } else if (isBrtLane) {
                    tracksHtml += geomFn(
                        `fill="none" stroke="${color}" stroke-width="${(baseWidth + 1.8).toFixed(1)}" stroke-opacity="${segOpacity}" stroke-linecap="${cap}" stroke-linejoin="round"`
                    );
                    tracksHtml += geomFn(
                        `fill="none" stroke="#FFFFFF" stroke-width="${(3.8 * widthScale).toFixed(1)}" stroke-opacity="${segOpacity * 0.95}" stroke-dasharray="9 6" stroke-linecap="${cap}" stroke-linejoin="round"`
                    );
                } else {
                    if (infra === "elevado") {
                        tracksHtml += geomFn(
                            `fill="none" stroke="#182026" stroke-width="${(baseWidth + 4.8).toFixed(1)}" stroke-opacity="${segOpacity * 0.36}" stroke-linecap="butt" stroke-linejoin="round"`
                        );
                        tracksHtml += geomFn(
                            `fill="none" stroke="#FFFFFF" stroke-width="${(baseWidth + 2.2).toFixed(1)}" stroke-opacity="${segOpacity * 0.94}" stroke-linecap="butt" stroke-linejoin="round"`
                        );
                    } else if (infra === "tunel_profundo") {
                        tracksHtml += geomFn(
                            `fill="none" stroke="#182026" stroke-width="${(baseWidth + 4.0).toFixed(1)}" stroke-opacity="${segOpacity * 0.38}" stroke-dasharray="7 5" stroke-linejoin="round"`
                        );
                    }
                    tracksHtml += geomFn(
                        `fill="none" stroke="${color}" stroke-width="${baseWidth.toFixed(1)}" stroke-opacity="${segOpacity}" stroke-linecap="${cap}" stroke-linejoin="round"`
                    );
                    if (infra === "superficial") {
                        tracksHtml += geomFn(
                            `fill="none" stroke="#FFFFFF" stroke-width="${(3.0 * widthScale).toFixed(1)}" stroke-opacity="${segOpacity * 0.80}" stroke-dasharray="3.5 7.5" stroke-linejoin="round"`
                        );
                    }
                }
            };

            // 1. Renderizar trazados por línea y segmento con uniones limpias y paralelismo / mitad y mitad
            for (const line of NetworkStore.lines) {
                const visible = this.isLineVisible(line);
                const lineOpacity = visible ? 1.0 : 0.08;

                // Agrupar paradas por rama (branch) para dibujar trazos limpios
                const branches = new Map();
                for (const stop of line.stops) {
                    const bKey = stop.branch || "main";
                    if (!branches.has(bKey)) branches.set(bKey, []);
                    branches.get(bKey).push(stop);
                }

                for (const [branchName, stops] of branches.entries()) {
                    const n = stops.length;
                    if (n < 2) continue;
                    const limit = (line.is_circular && branchName === "main") ? n : n - 1;
                    const circularRingGeom = (line.is_circular && branchName === "main")
                        ? this.detectCircularRingGeometry(line, stops)
                        : null;

                    for (let i = 0; i < limit; i++) {
                        const s1 = stops[i];
                        const s2 = stops[(i + 1) % n];
                        const st1 = NetworkStore.stationsById.get(normStationId(s1.station_id)) || s1;
                        const st2 = NetworkStore.stationsById.get(normStationId(s2.station_id)) || s2;

                        const matchesInfra = this.isSegmentMatchingInfraFilter(s1);
                        const segOpacity = matchesInfra ? lineOpacity : 0.07;
                        if (visible && matchesInfra) {
                            visibleStationIds.add(s1.station_id);
                            visibleStationIds.add(s2.station_id);
                        }

                        const strokeColor = NetworkStore.colorMode === "infra"
                            ? (INFRA_COLORS[s1.segment_infrastructure] || line.color)
                            : line.color;

                        const isBrt = line.network_type === "bus_articulado";
                        const isFeeder = line.line_subtype === "alimentadora" && line.code !== "A";
                        const isClosed = s1.segment_status === "closed_permanent" || s2.segment_status === "closed_permanent";
                        const isConst = s1.segment_status === "construction" || s2.segment_status === "construction";
                        const baseWidth = (
                            line.code === "A" ? 21.0 : (isBrt ? 13.4 : (isFeeder ? 13.0 : 15.2))
                        ) * widthScale;
                        const p1 = this.logicalToSvgCoords(st1.x, st1.y);
                        const p2 = this.logicalToSvgCoords(st2.x, st2.y);
                        const concentricArcPts = this.getSegmentConcentricArcPoints(line, branchName, stops, i, ringAGeom);
                        const wps = concentricArcPts ? [] : sanitizeWaypoints(s1.waypoints);
                        const scaledWps = concentricArcPts
                            ? concentricArcPts.slice(1, -1).map(pt => {
                                const spPt = this.logicalToSvgCoords(pt[0], pt[1]);
                                return [spPt.x, spPt.y];
                            })
                            : wps.map(wp => {
                                const spWp = this.logicalToSvgCoords(wp[0], wp[1]);
                                return [spWp.x, spWp.y];
                            });
                        const centerPts = [[p1.x, p1.y], ...scaledWps, [p2.x, p2.y]];

                        let sharedLayout = null;
                        if (!concentricArcPts && visible && matchesInfra) {
                            const edgeKey = this.canonicalEdgeKey(s1.station_id, s2.station_id);
                            sharedLayout = this.resolveSharedEdgeLayout(
                                sharedEdgeMap, edgeKey, line, branchName, i, s1, s2, wps, widthScale, baseWidth
                            );
                        }

                        const explicitSplit = (!concentricArcPts && visible && matchesInfra && (!sharedLayout || !sharedLayout.isMetroBrtSplit))
                            ? this.getExplicitMetroBrtSplit(line, branchName, s1, s2)
                            : null;

                        const segTag = `${line.code}|${branchName}|${i}`;
                        const collinearOv = (!concentricArcPts && visible && matchesInfra && !sharedLayout && !explicitSplit && !circularRingGeom && wps.length === 0)
                            ? collinearOverlapMap.get(segTag)
                            : null;

                        let rawPts = centerPts;
                        if (sharedLayout && !circularRingGeom) {
                            rawPts = this.offsetPolylinePoints(centerPts, sharedLayout.offset);
                        }

                        // Arco circular verdadero estilo Metro de Moscú (Koltsevaya) cuando todas las estaciones forman circunferencia
                        let arcPathD = null;
                        let centerArcPathD = null;
                        if (circularRingGeom && wps.length === 0 && (!sharedLayout || sharedLayout.isMetroBrtSplit)) {
                            const centerArc = this.offsetCircularArcPath(p1, p2, circularRingGeom, 0);
                            if (centerArc) {
                                centerArcPathD = centerArc.d;
                                const shiftArc = sharedLayout?.isMetroBrtSplit
                                    ? this.offsetCircularArcPath(p1, p2, circularRingGeom, sharedLayout.radialOffset)
                                    : centerArc;
                                arcPathD = shiftArc ? shiftArc.d : centerArc.d;
                                if (visible && matchesInfra) {
                                    const midAng = centerArc.ang1 + (circularRingGeom.sweep === 1 ? 1 : -1) * (centerArc.delta * 0.5);
                                    const midX = circularRingGeom.svgCx + circularRingGeom.svgR * Math.cos(midAng);
                                    const midY = circularRingGeom.svgCy + circularRingGeom.svgR * Math.sin(midAng);
                                    const segPts = [[p1.x, p1.y], [midX, midY], [p2.x, p2.y]];
                                    for (let k = 0; k < 2; k++) {
                                        const ax = segPts[k][0], ay = segPts[k][1];
                                        const bx = segPts[k + 1][0], by = segPts[k + 1][1];
                                        visibleTrackSegs.push({
                                            x1: ax, y1: ay, x2: bx, y2: by,
                                            minX: Math.min(ax, bx) - 10, maxX: Math.max(ax, bx) + 10,
                                            minY: Math.min(ay, by) - 10, maxY: Math.max(ay, by) + 10
                                        });
                                    }
                                }
                            }
                        }

                        if (!arcPathD && visible && matchesInfra) {
                            for (let k = 0; k < rawPts.length - 1; k++) {
                                const ax = rawPts[k][0], ay = rawPts[k][1];
                                const bx = rawPts[k + 1][0], by = rawPts[k + 1][1];
                                visibleTrackSegs.push({
                                    x1: ax, y1: ay, x2: bx, y2: by,
                                    minX: Math.min(ax, bx) - 10, maxX: Math.max(ax, bx) + 10,
                                    minY: Math.min(ay, by) - 10, maxY: Math.max(ay, by) + 10
                                });
                            }
                        }

                        const polyPts = rawPts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
                        const centerPolyPts = centerPts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
                        const renderTrackGeom = (attrs) => arcPathD
                            ? `<path d="${arcPathD}" ${attrs} />`
                            : `<polyline points="${polyPts}" ${attrs} />`;
                        const renderCenterGeom = (attrs) => centerArcPathD
                            ? `<path d="${centerArcPathD}" ${attrs} />`
                            : `<polyline points="${centerPolyPts}" ${attrs} />`;

                        if (NetworkStore.editMode && visible && matchesInfra) {
                            trackHitsHtml += renderCenterGeom(
                                `class="svg-track-hit" data-line-code="${escapeHtml(line.code)}" data-ls-id="${s1.id}" data-s1-id="${s1.station_id}" data-s2-id="${s2.station_id}" fill="none" stroke="transparent" stroke-width="${(Math.max(26, baseWidth + 12)).toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"`
                            );
                        }

                        // Caso A: Emparejamiento automático Metro + BRT en el mismo par de estaciones (mitad y mitad)
                        if (sharedLayout && sharedLayout.isMetroBrtSplit) {
                            if (sharedLayout.emitCasing && !isClosed) {
                                tracksCasingHtml += renderCenterGeom(
                                    `fill="none" stroke="var(--bg-canvas)" stroke-width="${(sharedLayout.combinedWidth + 3.4).toFixed(1)}" stroke-opacity="0.88" stroke-linecap="round" stroke-linejoin="round"`
                                );
                            }
                            emitHalfLaneTrack(renderTrackGeom, {
                                color: strokeColor,
                                laneWidth: sharedLayout.laneWidth,
                                segOpacity,
                                isBrtLane: isBrt,
                                isClosed,
                                isConst,
                                infra: s1.segment_infrastructure,
                                brtStripeWidth: sharedLayout.brtStripeWidth
                            });
                            continue;
                        }

                        // Caso B: Emparejamiento explícito Metro + BRT configurado en custom_geometry.metro_brt_split_segments
                        if (explicitSplit) {
                            const hasLineA = explicitSplit.metroLine.code === "A";
                            const combinedWidth = (hasLineA ? 21.0 : 16.0) * widthScale;
                            const halfW = combinedWidth / 2;
                            const laneWidth = halfW + 0.3 * widthScale;
                            const metroSide = explicitSplit.swapSides ? 1 : -1;
                            const brtSide = -metroSide;
                            const brtStripeWidth = Math.max(1.8, Math.min(2.6, laneWidth * 0.28)) * widthScale;
                            const metroColor = NetworkStore.colorMode === "infra"
                                ? (INFRA_COLORS[s1.segment_infrastructure] || explicitSplit.metroLine.color)
                                : explicitSplit.metroLine.color;
                            const brtColor = NetworkStore.colorMode === "infra"
                                ? (INFRA_COLORS[s1.segment_infrastructure] || explicitSplit.brtLine.color)
                                : explicitSplit.brtLine.color;

                            if (!isClosed) {
                                tracksCasingHtml += renderCenterGeom(
                                    `fill="none" stroke="var(--bg-canvas)" stroke-width="${(combinedWidth + 3.4).toFixed(1)}" stroke-opacity="0.88" stroke-linecap="round" stroke-linejoin="round"`
                                );
                            }

                            let renderMetroGeom;
                            let renderBrtGeom;
                            if (centerArcPathD && circularRingGeom) {
                                const mArc = this.offsetCircularArcPath(p1, p2, circularRingGeom, metroSide * (halfW / 2));
                                const bArc = this.offsetCircularArcPath(p1, p2, circularRingGeom, brtSide * (halfW / 2));
                                const mD = mArc ? mArc.d : centerArcPathD;
                                const bD = bArc ? bArc.d : centerArcPathD;
                                renderMetroGeom = (attrs) => `<path d="${mD}" ${attrs} />`;
                                renderBrtGeom = (attrs) => `<path d="${bD}" ${attrs} />`;
                            } else {
                                const mPts = this.offsetPolylinePoints(centerPts, metroSide * (halfW / 2))
                                    .map(pt => `${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(" ");
                                const bPts = this.offsetPolylinePoints(centerPts, brtSide * (halfW / 2))
                                    .map(pt => `${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(" ");
                                renderMetroGeom = (attrs) => `<polyline points="${mPts}" ${attrs} />`;
                                renderBrtGeom = (attrs) => `<polyline points="${bPts}" ${attrs} />`;
                            }

                            emitHalfLaneTrack(renderMetroGeom, {
                                color: metroColor,
                                laneWidth,
                                segOpacity,
                                isBrtLane: false,
                                isClosed,
                                isConst,
                                infra: s1.segment_infrastructure,
                                brtStripeWidth
                            });
                            emitHalfLaneTrack(renderBrtGeom, {
                                color: brtColor,
                                laneWidth,
                                segOpacity,
                                isBrtLane: true,
                                isClosed,
                                isConst,
                                infra: s1.segment_infrastructure,
                                brtStripeWidth
                            });
                            continue;
                        }

                        // Caso C: Solapamiento colineal geométrico (ej. tramo largo Metro compartido con sub-tramos BRT)
                        if (collinearOv && collinearOv.intervals.length > 0) {
                            const dx = p2.x - p1.x;
                            const dy = p2.y - p1.y;
                            const laneWidth = collinearOv.halfW + 0.3 * widthScale;
                            const brtStripeWidth = Math.max(1.8, Math.min(2.6, laneWidth * 0.28)) * widthScale;
                            const sideShift = collinearOv.isBrt ? (collinearOv.halfW / 2) : (-collinearOv.halfW / 2);
                            const ox = collinearOv.refNx * sideShift;
                            const oy = collinearOv.refNy * sideShift;

                            let cursor = 0;
                            for (const [lo, hi] of collinearOv.intervals) {
                                if (lo - cursor > 0.005) {
                                    const ax = p1.x + dx * cursor, ay = p1.y + dy * cursor;
                                    const bx = p1.x + dx * lo, by = p1.y + dy * lo;
                                    const subStr = `${ax.toFixed(1)},${ay.toFixed(1)} ${bx.toFixed(1)},${by.toFixed(1)}`;
                                    const subFn = (attrs) => `<polyline points="${subStr}" ${attrs} />`;
                                    if (!isClosed) {
                                        tracksCasingHtml += subFn(
                                            `fill="none" stroke="var(--bg-canvas)" stroke-width="${(baseWidth + 3.4).toFixed(1)}" stroke-opacity="0.88" stroke-linecap="butt" stroke-linejoin="round"`
                                        );
                                    }
                                    emitFullTrack(subFn, {
                                        color: strokeColor, baseWidth, segOpacity, isBrtLane: isBrt,
                                        isClosed, isConst, infra: s1.segment_infrastructure, cap: "butt"
                                    });
                                }

                                const sx1 = p1.x + dx * lo, sy1 = p1.y + dy * lo;
                                const sx2 = p1.x + dx * hi, sy2 = p1.y + dy * hi;
                                if (!collinearOv.isBrt && !isClosed) {
                                    const cStr = `${sx1.toFixed(1)},${sy1.toFixed(1)} ${sx2.toFixed(1)},${sy2.toFixed(1)}`;
                                    tracksCasingHtml += `<polyline points="${cStr}" fill="none" stroke="var(--bg-canvas)" stroke-width="${(collinearOv.combinedWidth + 3.4).toFixed(1)}" stroke-opacity="0.88" stroke-linecap="butt" stroke-linejoin="round" />`;
                                }
                                const hStr = `${(sx1 + ox).toFixed(1)},${(sy1 + oy).toFixed(1)} ${(sx2 + ox).toFixed(1)},${(sy2 + oy).toFixed(1)}`;
                                const halfFn = (attrs) => `<polyline points="${hStr}" ${attrs} />`;
                                emitHalfLaneTrack(halfFn, {
                                    color: strokeColor, laneWidth, segOpacity, isBrtLane: collinearOv.isBrt,
                                    isClosed, isConst, infra: s1.segment_infrastructure, brtStripeWidth
                                });
                                cursor = Math.max(cursor, hi);
                            }
                            if (1 - cursor > 0.005) {
                                const ax = p1.x + dx * cursor, ay = p1.y + dy * cursor;
                                const subStr = `${ax.toFixed(1)},${ay.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
                                const subFn = (attrs) => `<polyline points="${subStr}" ${attrs} />`;
                                if (!isClosed) {
                                    tracksCasingHtml += subFn(
                                        `fill="none" stroke="var(--bg-canvas)" stroke-width="${(baseWidth + 3.4).toFixed(1)}" stroke-opacity="0.88" stroke-linecap="butt" stroke-linejoin="round"`
                                    );
                                }
                                emitFullTrack(subFn, {
                                    color: strokeColor, baseWidth, segOpacity, isBrtLane: isBrt,
                                    isClosed, isConst, infra: s1.segment_infrastructure, cap: "butt"
                                });
                            }
                            continue;
                        }

                        // Caso D: Tramo normal o paralelo del mismo modo (Metro+Metro / BRT+BRT)
                        if (visible && matchesInfra && !isClosed) {
                            tracksCasingHtml += renderTrackGeom(
                                `fill="none" stroke="var(--bg-canvas)" stroke-width="${(baseWidth + 3.4).toFixed(1)}" stroke-opacity="0.88" stroke-linecap="round" stroke-linejoin="round"`
                            );
                        }

                        emitFullTrack(renderTrackGeom, {
                            color: strokeColor,
                            baseWidth,
                            segOpacity,
                            isBrtLane: isBrt,
                            isClosed,
                            isConst,
                            infra: s1.segment_infrastructure,
                            cap: "round"
                        });
                    }
                }
            }
            tracksLayer.innerHTML = tracksCasingHtml + tracksHtml;
            if (trackHitsLayer) trackHitsLayer.innerHTML = trackHitsHtml;

            // 2. Renderizar las estaciones, los iconos numéricos de terminal al lado, sus tags y etiquetas anti-colisión
            let stationsHtml = "";
            let terminalBadgesHtml = "";
            let tagsHtml = "";
            const placedTerminalCenters = [];
            const neighborsCache = this.buildStationNeighborsCache();
            const labelObstacles = [];
            const labelItems = [];
            const isCloseZoom = (this.viewBox?.w || 4380) < 2400;

            for (const st of NetworkStore.stations) {
                const sp = this.logicalToSvgCoords(st.x, st.y);
                const isVis = visibleStationIds.has(st.id) || (!st.lines || st.lines.length === 0);
                const stOpacity = isVis ? 1.0 : 0.12;
                const isSelected = st.id === NetworkStore.selectedStationId;
                const isClosed = st.operational_status === "closed_permanent";
                const constSummary = this.getStationConstructionSummary(st);
                const isConst = constSummary.isWholeStationConst;
                const hasPartialConst = constSummary.hasPartialConst;
                const hasAnyConst = constSummary.hasAnyConst;
                const isOrphan = !st.lines || st.lines.length === 0;
                const onlyBrt = !isOrphan && st.lines.every(c => c.startsWith("S"));
                const primaryLine = (!isOrphan && st.lines.length >= 1) ? NetworkStore.linesByCode.get(st.lines[0]) : null;
                const stationCustomStroke = st.custom_color || (primaryLine ? primaryLine.color : (isOrphan ? "#94a3b8" : "#182026"));

                const servedLinesArr = Array.isArray(st.lines) ? st.lines : [];
                const lineCount = servedLinesArr.length;
                const isTransfer = st.is_transfer || lineCount > 1;
                const transferOuterR = isSelected ? 15.2 : (lineCount >= 4 ? 13.5 : (lineCount === 3 ? 12.0 : 10.6));
                const radius = isSelected ? 14.0 : (isTransfer ? transferOuterR : (st.is_premium_stop ? 8.2 : 5.8));
                const fill = isClosed ? "#FDE8E8" : (isConst ? "#FEF3C7" : (isOrphan ? "var(--bg-surface)" : (st.is_premium_stop ? "#F59E0B" : "#FFFFFF")));
                const stroke = isSelected
                    ? "#0055A4"
                    : (isClosed ? "#9B2C2C" : (isConst ? "#D97706" : stationCustomStroke));
                const strokeW = isSelected ? 3.8 : (isTransfer ? 2.6 : 2.2);
                const orphanClass = isOrphan ? " orphan" : "";
                const constClass = hasAnyConst ? " in-construction" : "";
                const dashAttr = (isOrphan || isConst) ? ' stroke-dasharray="4.5 3"' : '';
                const orphanHint = isOrphan ? " · Estación huérfana (sin línea asignada)" : "";
                const constHint = isConst
                    ? " · En Construcción"
                    : (hasPartialConst ? ` · Correspondencia en Construcción (${constSummary.constLines.join(", ")})` : "");

                if (isVis) {
                    labelObstacles.push({
                        kind: "node",
                        stationId: st.id,
                        x1: sp.x - (radius + 3.5),
                        y1: sp.y - (radius + 3.5),
                        x2: sp.x + (radius + 3.5),
                        y2: sp.y + (radius + 3.5)
                    });
                }

                if (isTransfer) {
                    // Nodo de Correspondencia perfeccionado: doble anillo + indicadores de colores de líneas servidas
                    const outerR = transferOuterR;
                    const innerR = isSelected ? 8.4 : Math.max(5.2, outerR * 0.54);
                    const outerStroke = isSelected ? "#0055A4" : (isConst ? "#D97706" : (st.custom_color || "#0F172A"));
                    const innerStroke = isSelected ? "#0055A4" : (isConst ? "#D97706" : (st.custom_color || (primaryLine ? primaryLine.color : "#0F172A")));
                    const outerDash = isConst ? ' stroke-dasharray="4.5 2.5"' : dashAttr;
                    const constSet = new Set(constSummary.constLines);
                    const partialHalo = hasPartialConst
                        ? `<circle cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="${(outerR + 3.0).toFixed(1)}" fill="none" stroke="#D97706" stroke-width="2.1" stroke-dasharray="3.5 2.5" pointer-events="none" />`
                        : "";
                    let petalDots = "";
                    if (lineCount >= 2 && lineCount <= 6) {
                        const ringR = outerR - 1.2;
                        for (let li = 0; li < lineCount; li++) {
                            const lCode = servedLinesArr[li];
                            const lnObj = NetworkStore.linesByCode.get(lCode);
                            const isLineInConst = isConst || constSet.has(lCode);
                            const dotCol = isLineInConst ? "#FEF3C7" : (lnObj ? lnObj.color : "#64748b");
                            const dotStroke = isLineInConst ? "#D97706" : "#FFFFFF";
                            const dotDash = isLineInConst ? ' stroke-dasharray="2 1.2"' : '';
                            const ang = (-Math.PI / 2) + (li * 2 * Math.PI) / lineCount;
                            const dx = sp.x + Math.cos(ang) * ringR;
                            const dy = sp.y + Math.sin(ang) * ringR;
                            petalDots += `<circle cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="${isLineInConst ? "2.6" : "2.1"}" fill="${dotCol}" stroke="${dotStroke}" stroke-width="${isLineInConst ? "1.1" : "0.9"}"${dotDash} pointer-events="none" />`;
                        }
                    }
                    const constBadgeSvg = hasAnyConst
                        ? `<g transform="translate(${(sp.x + outerR - 1).toFixed(1)}, ${(sp.y - outerR + 1).toFixed(1)})" pointer-events="none">
                               <circle cx="0" cy="0" r="5.2" fill="#F59E0B" stroke="#FFFFFF" stroke-width="1.2" />
                               <path d="M -2.2 1.8 L 0 -2.4 L 2.2 1.8 Z" fill="#182026" />
                           </g>`
                        : "";
                    stationsHtml += `
                        <g class="svg-station-node transfer-node${orphanClass}${constClass}" data-station-id="${st.id}" opacity="${stOpacity}">
                            ${partialHalo}
                            <circle cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="${outerR}"
                                fill="${isConst ? "#FEF3C7" : "#FFFFFF"}" stroke="${outerStroke}" stroke-width="${strokeW}"${outerDash} />
                            <circle cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="${innerR}"
                                fill="${fill}" stroke="${innerStroke}" stroke-width="1.9"${isConst ? ' stroke-dasharray="3.5 2"' : ''} />
                            ${petalDots}
                            ${constBadgeSvg}
                            <title>${escapeHtml(st.name)} · Correspondencia (${servedLinesArr.map(c => constSet.has(c) || isConst ? `${c} [En Construcción]` : c).join(" / ")})${orphanHint}${constHint}</title>
                        </g>
                    `;
                } else if (onlyBrt) {
                    const half = radius * 0.95;
                    const constBadgeSvg = isConst
                        ? `<circle cx="${(sp.x + half).toFixed(1)}" cy="${(sp.y - half).toFixed(1)}" r="4.6" fill="#F59E0B" stroke="#FFFFFF" stroke-width="1.1" pointer-events="none" />`
                        : "";
                    stationsHtml += `
                        <g class="svg-station-node${orphanClass}${constClass}" data-station-id="${st.id}" opacity="${stOpacity}">
                            <rect x="${(sp.x - half).toFixed(1)}" y="${(sp.y - half).toFixed(1)}"
                                width="${(half * 2).toFixed(1)}" height="${(half * 2).toFixed(1)}" rx="2.5"
                                fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}"${dashAttr} />
                            ${constBadgeSvg}
                            <title>${escapeHtml(st.name)}${orphanHint}${constHint}</title>
                        </g>
                    `;
                } else {
                    const constBadgeSvg = isConst
                        ? `<circle cx="${(sp.x + radius).toFixed(1)}" cy="${(sp.y - radius).toFixed(1)}" r="4.6" fill="#F59E0B" stroke="#FFFFFF" stroke-width="1.1" pointer-events="none" />`
                        : "";
                    stationsHtml += `
                        <g class="svg-station-node${orphanClass}${constClass}" data-station-id="${st.id}" opacity="${stOpacity}">
                            <circle cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="${radius}"
                                fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}"${dashAttr} />
                            ${constBadgeSvg}
                            <title>${escapeHtml(st.name)}${orphanHint}${constHint}</title>
                        </g>
                    `;
                }

                if (isClosed && isVis) {
                    stationsHtml += `
                        <path d="M ${sp.x - 4.8} ${sp.y - 4.8} L ${sp.x + 4.8} ${sp.y + 4.8} M ${sp.x + 4.8} ${sp.y - 4.8} L ${sp.x - 4.8} ${sp.y + 4.8}"
                            stroke="#9B2C2C" stroke-width="2.2" pointer-events="none" />
                    `;
                }

                // 2A. Iconos con el número/código de línea al lado de cada terminal
                let rightBadgeMaxX = 0;
                let hasTopTerminalBadge = false;
                const termCodes = Array.isArray(st.terminal_lines) ? st.terminal_lines : [];
                if (termCodes.length > 0) {
                    for (const tCode of termCodes) {
                        const tLine = NetworkStore.linesByCode.get(tCode);
                        if (!tLine) continue;
                        const tLineVis = this.isLineVisible(tLine);
                        const badgeOp = tLineVis ? 1.0 : 0.08;
                        const { ux, uy, isEndpoint } = this.computeTerminalBadgeVector(st, tLine);
                        const isBrtBadge = tLine.network_type === "bus_articulado";
                        const rBadge = isBrtBadge ? 17.5 : 16.2;
                        const dist = radius + rBadge + 7.5;

                        let bx = sp.x + ux * dist;
                        let by = sp.y + uy * dist;

                        const perpX = -uy;
                        const perpY = ux;
                        const candidateOffsets = [0, 34, -34, 68, -68];
                        for (const off of candidateOffsets) {
                            const cx = sp.x + ux * dist + perpX * off;
                            const cy = sp.y + uy * dist + perpY * off;
                            const collides = placedTerminalCenters.some(
                                p => Math.hypot(p[0] - cx, p[1] - cy) < 32.5
                            );
                            if (!collides) {
                                bx = cx;
                                by = cy;
                                break;
                            }
                        }
                        placedTerminalCenters.push([bx, by]);

                        if (tLineVis) {
                            labelObstacles.push({
                                kind: "terminal",
                                stationId: st.id,
                                x1: bx - rBadge - 2,
                                y1: by - rBadge - 2,
                                x2: bx + rBadge + 2,
                                y2: by + rBadge + 2
                            });
                        }

                        if (bx > sp.x + 10 && Math.abs(by - sp.y) < 20) {
                            rightBadgeMaxX = Math.max(rightBadgeMaxX, bx + rBadge);
                        }
                        if (by < sp.y - 12 && Math.abs(bx - sp.x) < 22) {
                            hasTopTerminalBadge = true;
                        }

                        const fgText = getBadgeTextColor(tLine.color, tLine.text_color || "#FFFFFF");
                        const stubStartX = (sp.x + ux * (radius + 0.5)).toFixed(1);
                        const stubStartY = (sp.y + uy * (radius + 0.5)).toFixed(1);
                        const stubHtml = isEndpoint ? `
                            <line x1="${stubStartX}" y1="${stubStartY}" x2="${bx.toFixed(1)}" y2="${by.toFixed(1)}"
                                  stroke="${tLine.color}" stroke-width="${(Math.min(13, 11.5 * widthScale)).toFixed(1)}"
                                  stroke-linecap="round" opacity="${badgeOp}" pointer-events="none" />
                        ` : "";

                        if (isBrtBadge) {
                            terminalBadgesHtml += `
                                ${stubHtml}
                                <g class="svg-terminal-badge" data-station-id="${st.id}" data-line-code="${escapeHtml(tLine.code)}"
                                   transform="translate(${bx.toFixed(1)}, ${by.toFixed(1)})" opacity="${badgeOp}">
                                    <title>Terminal ${escapeHtml(tLine.name)}: ${escapeHtml(st.name)} (Clic para editar)</title>
                                    <rect x="-18.5" y="-14" width="37" height="28" rx="12"
                                          fill="${tLine.color}" stroke="#FFFFFF" stroke-width="2.6" />
                                    <text x="0" y="0" dy="0.35em" text-anchor="middle"
                                          fill="${fgText}" font-size="13.4" font-weight="800">${escapeHtml(tLine.code)}</text>
                                </g>
                            `;
                        } else {
                            const fSize = tLine.code.length >= 2 ? "14.2" : "16.4";
                            terminalBadgesHtml += `
                                ${stubHtml}
                                <g class="svg-terminal-badge" data-station-id="${st.id}" data-line-code="${escapeHtml(tLine.code)}"
                                   transform="translate(${bx.toFixed(1)}, ${by.toFixed(1)})" opacity="${badgeOp}">
                                    <title>Terminal ${escapeHtml(tLine.name)}: ${escapeHtml(st.name)} (Clic para editar)</title>
                                    <circle cx="0" cy="0" r="16.2"
                                            fill="${tLine.color}" stroke="#FFFFFF" stroke-width="2.7" />
                                    <text x="0" y="0" dy="0.35em" text-anchor="middle"
                                          fill="${fgText}" font-size="${fSize}" font-weight="800">${escapeHtml(tLine.code)}</text>
                                </g>
                            `;
                        }
                    }
                }

                // 2A-bis. Emblema de Terminal Ramal (EXCLUSIVO sistemas BRT bus_articulado)
                for (const tLine of NetworkStore.lines) {
                    if (tLine.network_type !== "bus_articulado") continue;
                    const cg = tLine.custom_geometry || {};
                    const branchTermIds = Array.isArray(cg.brt_branch_terminals) ? cg.brt_branch_terminals.map(Number) : [];
                    if (!branchTermIds.includes(Number(st.id))) continue;
                    const tLineVis = this.isLineVisible(tLine);
                    const badgeOp = tLineVis ? 0.96 : 0.08;
                    const { ux, uy } = this.computeTerminalBadgeVector(st, tLine);
                    const baseDist = radius + 24.0;
                    const perpX = -uy;
                    const perpY = ux;
                    let rbx = sp.x + ux * baseDist;
                    let rby = sp.y + uy * baseDist;
                    for (const off of [28, -28, 56, -56, 0]) {
                        const cx = sp.x + ux * baseDist + perpX * off;
                        const cy = sp.y + uy * baseDist + perpY * off;
                        const collides = placedTerminalCenters.some(p => Math.hypot(p[0] - cx, p[1] - cy) < 30.0);
                        if (!collides) {
                            rbx = cx;
                            rby = cy;
                            break;
                        }
                    }
                    placedTerminalCenters.push([rbx, rby]);
                    if (tLineVis) {
                        labelObstacles.push({
                            kind: "terminal",
                            stationId: st.id,
                            x1: rbx - 22,
                            y1: rby - 12,
                            x2: rbx + 22,
                            y2: rby + 12
                        });
                    }
                    if (rbx > sp.x + 10 && Math.abs(rby - sp.y) < 20) {
                        rightBadgeMaxX = Math.max(rightBadgeMaxX, rbx + 21);
                    }
                    const fgText = getBadgeTextColor(tLine.color, tLine.text_color || "#FFFFFF");
                    terminalBadgesHtml += `
                        <g class="svg-terminal-badge brt-branch-terminal-badge" data-station-id="${st.id}" data-line-code="${escapeHtml(tLine.code)}"
                           transform="translate(${rbx.toFixed(1)}, ${rby.toFixed(1)})" opacity="${badgeOp}">
                            <title>⑂ Terminal Ramal BRT (${escapeHtml(tLine.name)}): ${escapeHtml(st.name)}</title>
                            <rect x="-21" y="-10.5" width="42" height="21" rx="8"
                                  fill="${tLine.color}" stroke="#FFFFFF" stroke-width="2" stroke-dasharray="3.5 2" />
                            <text x="0" y="0" dy="0.35em" text-anchor="middle"
                                  fill="${fgText}" font-size="10.2" font-weight="800">${escapeHtml(tLine.code)}·R</text>
                        </g>
                    `;
                }

                // 2B. Tags con iconos vectoriales a un costado de la estación
                if (Array.isArray(st.icon_tags) && st.icon_tags.length > 0) {
                    const validTags = st.icon_tags.map(tid => STATION_ICON_TAGS_MAP.get(tid)).filter(Boolean);
                    if (validTags.length > 0) {
                        const baseTx = Math.max(sp.x + radius + 5.2, rightBadgeMaxX > 0 ? rightBadgeMaxX + 5.5 : 0);
                        const baseTy = sp.y - 8.0;
                        validTags.forEach((tagDef, tIdx) => {
                            const txNum = baseTx + tIdx * 18.0;
                            const tyNum = baseTy;
                            if (isVis) {
                                labelObstacles.push({
                                    kind: "tag",
                                    stationId: st.id,
                                    x1: txNum - 2,
                                    y1: tyNum - 2,
                                    x2: txNum + 18,
                                    y2: tyNum + 18
                                });
                            }
                            tagsHtml += `
                                <g class="svg-station-tag" data-station-id="${st.id}"
                                   transform="translate(${txNum.toFixed(1)}, ${tyNum.toFixed(1)})" opacity="${stOpacity}">
                                    <title>${escapeHtml(st.name)} · ${escapeHtml(tagDef.label)}</title>
                                    <rect x="0" y="0" width="16" height="16" rx="3.8"
                                          fill="${tagDef.bg}" stroke="#FFFFFF" stroke-width="1.35" />
                                    ${tagDef.svgPath}
                                </g>
                            `;
                        });
                    }
                }

                if (NetworkStore.showLabels && isVis) {
                    const hasTags = Array.isArray(st.icon_tags) && st.icon_tags.length > 0;
                    const hasTerm = termCodes.length > 0;
                    const showLabel = isSelected || isTransfer || st.is_terminal || hasTerm || st.is_premium_stop || isClosed || hasAnyConst || hasTags || isOrphan || Boolean(NetworkStore.isolatedLineCode) || isCloseZoom;
                    if (showLabel) {
                        let priority = 10;
                        if (isSelected) priority = 1000;
                        else if (hasTerm || st.is_terminal) priority = 500 + lineCount * 20;
                        else if (isTransfer) priority = 300 + lineCount * 25;
                        else if (st.is_premium_stop || isClosed || hasAnyConst || hasTags || isOrphan) priority = 160;
                        else if (NetworkStore.isolatedLineCode) priority = 90;

                        labelItems.push({
                            st,
                            sp,
                            radius,
                            hasTopTerminalBadge,
                            isTransfer,
                            hasTerm,
                            isSelected,
                            priority
                        });
                    }
                }
            }

            this._lastLabelScene = { labelItems, obstacles: labelObstacles, visibleTrackSegs, neighborsCache };
            this.lastLabelZoomW = this.viewBox?.w || 4380;
            const labelsHtml = NetworkStore.showLabels
                ? this.computeSmartLabelsHtml(labelItems, labelObstacles, visibleTrackSegs, neighborsCache)
                : "";

            stationsLayer.innerHTML = stationsHtml;
            if (terminalBadgesLayer) terminalBadgesLayer.innerHTML = terminalBadgesHtml;
            if (tagsLayer) tagsLayer.innerHTML = tagsHtml;
            labelsLayer.innerHTML = labelsHtml;
            this.renderCorridors();
            if (typeof RealtimeAlertEngine !== "undefined" && typeof RealtimeAlertEngine.renderMapBeacons === "function") {
                RealtimeAlertEngine.renderMapBeacons();
            }
            if (typeof TrainSimulationEngine !== "undefined" && typeof TrainSimulationEngine.syncWithRenderedTracks === "function") {
                TrainSimulationEngine.syncWithRenderedTracks(sharedEdgeMap, { isDragging: Boolean(this.dragTarget) });
            }
        },

        renderCorridors() {
            const corridorsLayer = document.getElementById("svgLayerCorridors");
            if (!corridorsLayer) return;

            const widthScale = NetworkStore.trackWidthScale || 1.0;
            const casingW = (13.8 * widthScale).toFixed(1);
            const fillW = (8.6 * widthScale).toFixed(1);
            const walkwayW = (2.4 * widthScale).toFixed(1);
            const dashStr = `${(4.2 * widthScale).toFixed(1)} ${(3.8 * widthScale).toFixed(1)}`;
            const hitW = (Math.max(26.0, 13.8 * widthScale + 12.0)).toFixed(1);

            let html = "";
            for (const corridor of NetworkStore.transferCorridors) {
                const s1Id = Number(corridor.station1_id || corridor.from_station_id || corridor.fromStationId);
                const s2Id = Number(corridor.station2_id || corridor.to_station_id || corridor.toStationId);
                const st1 = NetworkStore.stationsById.get(s1Id);
                const st2 = NetworkStore.stationsById.get(s2Id);
                if (!st1 || !st2) continue;

                // Si todas las líneas de ambas estaciones están ocultas, atenuar pasillo
                const st1Lines = Array.isArray(st1.lines) ? st1.lines : [];
                const st2Lines = Array.isArray(st2.lines) ? st2.lines : [];
                const allSt1Hidden = st1Lines.length > 0 && st1Lines.every(c => NetworkStore.isLineHidden(c));
                const allSt2Hidden = st2Lines.length > 0 && st2Lines.every(c => NetworkStore.isLineHidden(c));
                const isDimmed = allSt1Hidden && allSt2Hidden;
                const opacity = isDimmed ? 0.08 : 1.0;

                const p1 = this.logicalToSvgCoords(st1.x, st1.y);
                const p2 = this.logicalToSvgCoords(st2.x, st2.y);
                const wps = Array.isArray(corridor.waypoints) ? corridor.waypoints : [];
                const scaledWps = wps.map(wp => {
                    const spWp = this.logicalToSvgCoords(wp[0], wp[1]);
                    return [spWp.x, spWp.y];
                });
                const pts = [[p1.x, p1.y], ...scaledWps, [p2.x, p2.y]];
                const ptsStr = pts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");

                const [midX, midY] = this.computePolylineMidpoint(pts);
                const polyLenLogical = this.computePolylineLength([[st1.x, st1.y], ...wps, [st2.x, st2.y]]);
                const distMeters = corridor.distance_meters || corridor.distance_m || Math.max(30, Math.round(polyLenLogical * 18.5));
                const walkMin = corridor.walking_minutes || Math.max(1, Math.round(distMeters / 75));
                const isConst = corridor.status === "construction" || corridor.operational_status === "construction";
                const constBadgeCls = isConst ? " in-construction" : "";
                const badgeIcon = isConst ? "🚧 Obra · " : "🚶 ";
                const badgeText = isConst ? `${badgeIcon}${distMeters}m` : `${badgeIcon}${distMeters}m · ${walkMin}m`;
                const titleSuffix = isConst ? " · En Construcción" : "";

                html += `
                    <g class="svg-transfer-corridor${constBadgeCls}" data-corridor-id="${corridor.id}" opacity="${opacity}">
                        <title>Pasillo de correspondencia: ${escapeHtml(st1.name)} ⇄ ${escapeHtml(st2.name)} (${distMeters}m · ~${walkMin} min${titleSuffix})</title>
                        <polyline class="corridor-casing" points="${ptsStr}" stroke="${isConst ? "#D97706" : "#475569"}" stroke-width="${casingW}" stroke-linecap="round" stroke-linejoin="round" fill="none" />
                        <polyline class="corridor-fill" points="${ptsStr}" stroke="${isConst ? "#FEF3C7" : "#1E293B"}" stroke-width="${fillW}" stroke-linecap="round" stroke-linejoin="round" fill="none" />
                        <polyline class="corridor-walkway" points="${ptsStr}" stroke="${isConst ? "#D97706" : "#94A3B8"}" stroke-width="${walkwayW}" stroke-dasharray="${dashStr}" stroke-linecap="round" stroke-linejoin="round" fill="none" />
                        <polyline class="corridor-hit-area" points="${ptsStr}" stroke="transparent" stroke-width="${hitW}" stroke-linecap="round" stroke-linejoin="round" fill="none" />
                        <g class="corridor-badge" transform="translate(${midX.toFixed(1)}, ${midY.toFixed(1)})">
                            <rect x="-46" y="-11" width="92" height="22" rx="11" fill="#1A2232" fill-opacity="0.94" stroke="#475569" stroke-width="1.2" />
                            <text x="0" y="0" dy="0.35em" text-anchor="middle" fill="#F1F5F9" font-size="10.5" font-weight="600" font-family="system-ui, sans-serif">${badgeText}</text>
                        </g>
                        ${NetworkStore.editMode ? `
                            <g class="corridor-action-btn corridor-snap-btn" data-action="snap-corridor" data-corridor-id="${corridor.id}" transform="translate(${(midX - 56).toFixed(1)}, ${midY.toFixed(1)})">
                                <title>Auto-alinear pasillo a 0° / 45° / 90°</title>
                                <circle cx="0" cy="0" r="8.5" fill="#0284C7" stroke="#FFFFFF" stroke-width="1.5" />
                                <text x="0" y="0" dy="0.35em" text-anchor="middle" fill="#FFFFFF" font-size="9.5" font-weight="bold">⚡</text>
                            </g>
                            <g class="corridor-action-btn corridor-const-btn" data-action="const-corridor" data-corridor-id="${corridor.id}" transform="translate(${(midX + 56).toFixed(1)}, ${midY.toFixed(1)})">
                                <title>${isConst ? "Marcar pasillo operativo" : "Poner pasillo en construcción"}</title>
                                <circle cx="0" cy="0" r="8.5" fill="${isConst ? "#16A34A" : "#D97706"}" stroke="#FFFFFF" stroke-width="1.5" />
                                <text x="0" y="0" dy="0.35em" text-anchor="middle" fill="#FFFFFF" font-size="9" font-weight="bold">${isConst ? "✓" : "🚧"}</text>
                            </g>
                            <g class="corridor-delete-btn" data-action="delete-corridor" data-corridor-id="${corridor.id}" transform="translate(${(midX + 76).toFixed(1)}, ${midY.toFixed(1)})">
                                <title>Eliminar pasillo</title>
                                <circle cx="0" cy="0" r="8.5" fill="#EF4444" stroke="#FFFFFF" stroke-width="1.5" />
                                <text x="0" y="0" dy="0.35em" text-anchor="middle" fill="#FFFFFF" font-size="11" font-weight="bold">×</text>
                            </g>
                        ` : ''}
                    </g>
                `;
            }
            corridorsLayer.innerHTML = html;
        },

        buildTrainNodes() {
            const layer = document.getElementById("svgLayerTrains");
            if (!layer) return;
            layer.innerHTML = "";
            TrainSimulationEngine.svgTrainElements.clear();

            const ns = "http://www.w3.org/2000/svg";
            const mk = (tag, attrs) => {
                const el = document.createElementNS(ns, tag);
                for (const [k, v] of Object.entries(attrs)) {
                    el.setAttribute(k, String(v));
                }
                return el;
            };

            for (const train of TrainSimulationEngine.trains) {
                const g = mk("g", {
                    class: train.isReinforcement ? "svg-train-group reinforcement-train" : "svg-train-group",
                    "data-train-id": train.id
                });
                const isBrt = train.networkType === "bus_articulado";

                if (train.isReinforcement) {
                    g.appendChild(mk("rect", {
                        class: "train-reinforcement-halo",
                        x: "-20.5",
                        y: "-9.0",
                        width: "41",
                        height: "18",
                        rx: "6.5",
                        fill: "none",
                        stroke: "#10B981",
                        "stroke-width": "2.0",
                        "stroke-dasharray": "4 2.5",
                        opacity: "0.9"
                    }));
                }

                // Halo de precaución por clima o alerta PCCO
                const cautionRing = mk("rect", {
                    class: "train-caution-ring",
                    x: "-21",
                    y: "-9.5",
                    width: "42",
                    height: "19",
                    rx: "7",
                    fill: "none",
                    stroke: "#F59E0B",
                    "stroke-width": "2.2",
                    opacity: "0"
                });
                g.appendChild(cautionRing);

                if (isBrt) {
                    const isBranchUnit = Array.isArray(train.routeStops) && train.routeStops.some(s => s.branch && s.branch !== "main");
                    if (isBranchUnit) {
                        // Prototipo BRT-18E Articulado Eléctrico (2 módulos + fuelle articulado acanalado + pod baterías/HVAC)
                        g.appendChild(mk("rect", { x: "-15", y: "-6.6", width: "30", height: "13.2", rx: "4.0", fill: "#0F172A", opacity: "0.28" }));
                        g.appendChild(mk("rect", { x: "-14.2", y: "-5.7", width: "12.4", height: "11.4", rx: "2.4", fill: train.color, stroke: "#0F172A", "stroke-width": "1.25" }));
                        // Fuelle acanalado central
                        g.appendChild(mk("rect", { x: "-1.8", y: "-4.7", width: "3.4", height: "9.4", rx: "0.6", fill: "#1E293B" }));
                        g.appendChild(mk("line", { x1: "-0.1", y1: "-4.5", x2: "-0.1", y2: "4.5", stroke: "#64748B", "stroke-width": "0.8" }));
                        // Módulo delantero aerodinámico
                        g.appendChild(mk("rect", { x: "1.6", y: "-5.7", width: "13.2", height: "11.4", rx: "3.8", fill: train.color, stroke: "#0F172A", "stroke-width": "1.25" }));
                        // Ventanillas panorámicas y carenado de techo (batería + HVAC)
                        g.appendChild(mk("rect", { x: "-11.8", y: "-3.6", width: "8.2", height: "7.2", rx: "1.3", fill: "#0F172A", opacity: "0.42" }));
                        g.appendChild(mk("rect", { x: "3.4", y: "-3.6", width: "7.6", height: "7.2", rx: "1.3", fill: "#0F172A", opacity: "0.42" }));
                        g.appendChild(mk("rect", { x: "-10.5", y: "-2.1", width: "6.4", height: "4.2", rx: "1.0", fill: "#E2E8F0", stroke: "#475569", "stroke-width": "0.65" }));
                        g.appendChild(mk("rect", { x: "4.0", y: "-2.1", width: "5.2", height: "4.2", rx: "1.0", fill: "#E2E8F0", stroke: "#475569", "stroke-width": "0.65" }));
                        // Parabrisas curvo + matriz LED de ruta
                        g.appendChild(mk("rect", { x: "11.2", y: "-4.1", width: "2.7", height: "8.2", rx: "1.1", fill: "#0B1220" }));
                        g.appendChild(mk("rect", { x: "10.0", y: "-2.2", width: "1.1", height: "4.4", rx: "0.4", fill: "#FACC15" }));
                        // Faros LED DRL y luces de freno
                        g.appendChild(mk("circle", { cx: "14.2", cy: "-3.1", r: "1.3", fill: "#FEF9C3" }));
                        g.appendChild(mk("circle", { cx: "14.2", cy: "3.1", r: "1.3", fill: "#FEF9C3" }));
                        g.appendChild(mk("rect", { class: "train-brake-lights", x: "-14.2", y: "-4.0", width: "1.2", height: "2.4", rx: "0.5", fill: "#EF4444", opacity: "0.4" }));
                        g.appendChild(mk("rect", { class: "train-brake-lights", x: "-14.2", y: "1.6", width: "1.2", height: "2.4", rx: "0.5", fill: "#EF4444", opacity: "0.4" }));
                    } else {
                        // Prototipo BRT-27E Biarticulado Troncal Eléctrico (3 módulos + 2 fuelles acanalados + pantógrafo techo)
                        g.appendChild(mk("rect", { x: "-17.6", y: "-6.8", width: "35.2", height: "13.6", rx: "4.4", fill: "#0F172A", opacity: "0.28" }));
                        // Módulo trasero
                        g.appendChild(mk("rect", { x: "-16.8", y: "-5.7", width: "9.8", height: "11.4", rx: "2.4", fill: train.color, stroke: "#0F172A", "stroke-width": "1.25" }));
                        // Fuelle 1
                        g.appendChild(mk("rect", { x: "-7.0", y: "-4.6", width: "2.4", height: "9.2", fill: "#1E293B" }));
                        g.appendChild(mk("line", { x1: "-5.8", y1: "-4.4", x2: "-5.8", y2: "4.4", stroke: "#64748B", "stroke-width": "0.7" }));
                        // Módulo central
                        g.appendChild(mk("rect", { x: "-4.6", y: "-5.7", width: "9.0", height: "11.4", rx: "1.2", fill: train.color, stroke: "#0F172A", "stroke-width": "1.25" }));
                        // Fuelle 2
                        g.appendChild(mk("rect", { x: "4.4", y: "-4.6", width: "2.4", height: "9.2", fill: "#1E293B" }));
                        g.appendChild(mk("line", { x1: "5.6", y1: "-4.4", x2: "5.6", y2: "4.4", stroke: "#64748B", "stroke-width": "0.7" }));
                        // Cabina delantera perfilada
                        g.appendChild(mk("rect", { x: "6.8", y: "-5.7", width: "10.6", height: "11.4", rx: "4.0", fill: train.color, stroke: "#0F172A", "stroke-width": "1.25" }));
                        // Banda lateral continua + pods de baterías / HVAC y módulo de carga rápida
                        g.appendChild(mk("rect", { x: "-14.4", y: "-3.6", width: "6.2", height: "7.2", rx: "1.1", fill: "#0F172A", opacity: "0.42" }));
                        g.appendChild(mk("rect", { x: "-3.1", y: "-3.6", width: "6.0", height: "7.2", rx: "1.1", fill: "#0F172A", opacity: "0.42" }));
                        g.appendChild(mk("rect", { x: "8.1", y: "-3.6", width: "5.2", height: "7.2", rx: "1.1", fill: "#0F172A", opacity: "0.42" }));
                        g.appendChild(mk("rect", { x: "-13.2", y: "-2.0", width: "4.6", height: "4.0", rx: "0.9", fill: "#E2E8F0", stroke: "#475569", "stroke-width": "0.6" }));
                        g.appendChild(mk("rect", { x: "-2.1", y: "-2.0", width: "4.2", height: "4.0", rx: "0.9", fill: "#F8FAFC", stroke: "#475569", "stroke-width": "0.6" }));
                        g.appendChild(mk("rect", { x: "8.8", y: "-2.0", width: "3.4", height: "4.0", rx: "0.9", fill: "#E2E8F0", stroke: "#475569", "stroke-width": "0.6" }));
                        // Parabrisas panorámico envolvente + letrero LED ámbar frontal
                        g.appendChild(mk("rect", { x: "13.7", y: "-4.1", width: "2.7", height: "8.2", rx: "1.1", fill: "#0B1220" }));
                        g.appendChild(mk("rect", { x: "12.5", y: "-2.3", width: "1.1", height: "4.6", rx: "0.4", fill: "#FACC15" }));
                        // Faros LED diurnos y barras traseras de frenado
                        g.appendChild(mk("circle", { cx: "16.8", cy: "-3.0", r: "1.35", fill: "#FEF9C3" }));
                        g.appendChild(mk("circle", { cx: "16.8", cy: "3.0", r: "1.35", fill: "#FEF9C3" }));
                        g.appendChild(mk("rect", { class: "train-brake-lights", x: "-16.8", y: "-4.1", width: "1.2", height: "2.5", rx: "0.5", fill: "#EF4444", opacity: "0.4" }));
                        g.appendChild(mk("rect", { class: "train-brake-lights", x: "-16.8", y: "1.6", width: "1.2", height: "2.5", rx: "0.5", fill: "#EF4444", opacity: "0.4" }));
                    }
                } else {
                    // Convoy de Metro articulado de 3 carros con fuelles, ventanas y faros LED
                    const strokeMain = train.isPremium ? "#F59E0B" : "#0F172A";
                    // Sombra sutil bajo el convoy
                    g.appendChild(mk("rect", { x: "-17.5", y: "-6.6", width: "35", height: "13.2", rx: "4.6", fill: "#0F172A", opacity: "0.26" }));
                    // Carro trasero
                    g.appendChild(mk("rect", { x: "-17.0", y: "-5.6", width: "10.2", height: "11.2", rx: "3.2", fill: train.color, stroke: strokeMain, "stroke-width": train.isPremium ? "1.8" : "1.3" }));
                    // Fuelle 1
                    g.appendChild(mk("rect", { x: "-6.8", y: "-4.4", width: "2.2", height: "8.8", fill: "#1E293B" }));
                    // Carro intermedio
                    g.appendChild(mk("rect", { x: "-4.6", y: "-5.6", width: "9.2", height: "11.2", rx: "1.4", fill: train.color, stroke: strokeMain, "stroke-width": train.isPremium ? "1.8" : "1.3" }));
                    // Fuelle 2
                    g.appendChild(mk("rect", { x: "4.6", y: "-4.4", width: "2.2", height: "8.8", fill: "#1E293B" }));
                    // Carro cabina delantera aerodinámica
                    g.appendChild(mk("rect", { x: "6.8", y: "-5.6", width: "10.4", height: "11.2", rx: "4.2", fill: train.color, stroke: strokeMain, "stroke-width": train.isPremium ? "1.8" : "1.3" }));
                    // Franja superior de ventanas y techo
                    g.appendChild(mk("rect", { x: "-14.2", y: "-3.6", width: "5.2", height: "7.2", rx: "1.2", fill: "#0F172A", opacity: "0.52" }));
                    g.appendChild(mk("rect", { x: "-2.8", y: "-3.6", width: "5.6", height: "7.2", rx: "1.2", fill: "#0F172A", opacity: "0.52" }));
                    g.appendChild(mk("rect", { x: "8.2", y: "-3.6", width: "5.2", height: "7.2", rx: "1.2", fill: "#0F172A", opacity: "0.52" }));
                    // Franja dorada para Expreso Premium
                    if (train.isPremium) {
                        g.appendChild(mk("line", { x1: "-15", y1: "0", x2: "15", y2: "0", stroke: "#FDE68A", "stroke-width": "1.6", opacity: "0.9" }));
                    }
                    // Cabina panorámica frontal
                    g.appendChild(mk("rect", { x: "13.6", y: "-3.5", width: "2.5", height: "7.0", rx: "1.0", fill: "#0F172A", opacity: "0.85" }));
                    // Doble faro LED delantero
                    g.appendChild(mk("circle", { cx: "16.6", cy: "-2.6", r: "1.35", fill: "#FFFFFF" }));
                    g.appendChild(mk("circle", { cx: "16.6", cy: "2.6", r: "1.35", fill: "#FFFFFF" }));
                    // Doble luz trasera de frenado
                    g.appendChild(mk("circle", { class: "train-brake-lights", cx: "-16.4", cy: "-2.7", r: "1.4", fill: "#EF4444", opacity: "0.35" }));
                    g.appendChild(mk("circle", { class: "train-brake-lights", cx: "-16.4", cy: "2.7", r: "1.4", fill: "#EF4444", opacity: "0.35" }));
                }

                layer.appendChild(g);
                TrainSimulationEngine.svgTrainElements.set(train.id, g);
            }
            this.syncTrainsDOM();
        },

        syncTrainsDOM() {
            for (const train of TrainSimulationEngine.trains) {
                const g = TrainSimulationEngine.svgTrainElements.get(train.id);
                if (!g) continue;

                const line = NetworkStore.linesByCode.get(train.lineCode);
                const visible = TrainSimulationEngine.isTrainVisibleOnMap(train);
                if (!visible || !line) {
                    g.setAttribute("display", "none");
                    continue;
                }
                g.removeAttribute("display");
                const scale = (train.id === NetworkStore.selectedTrainId) ? 1.45 : 1.0;
                const sp = this.logicalToSvgCoords(train.x, train.y);
                g.setAttribute(
                    "transform",
                    `translate(${sp.x.toFixed(1)}, ${sp.y.toFixed(1)}) rotate(${train.angleDeg.toFixed(1)}) scale(${scale})`
                );
                g.setAttribute("data-braking", train.isBraking ? "true" : "false");
                const caution = (train.weatherFactor != null && train.weatherFactor < 0.9) || (line.effective_speed_factor != null && line.effective_speed_factor < 0.85);
                g.setAttribute("data-weather-caution", caution ? "true" : "false");
            }
        },

        findStopByLsId(lineCode, lsId) {
            const ln = NetworkStore.linesByCode.get(lineCode);
            if (!ln) return null;
            return ln.stops.find(s => s.id === Number(lsId)) || null;
        },

        findClosestSegmentInsertIndex(pts, px, py) {
            let bestIdx = 0;
            let bestDist = Infinity;
            for (let i = 0; i < pts.length - 1; i++) {
                const [x1, y1] = pts[i];
                const [x2, y2] = pts[i + 1];
                const dx = x2 - x1;
                const dy = y2 - y1;
                const lenSq = dx * dx + dy * dy;
                let t = lenSq > 0.001 ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0;
                t = Math.max(0, Math.min(1, t));
                const projX = x1 + t * dx;
                const projY = y1 + t * dy;
                const dist = Math.hypot(px - projX, py - projY);
                if (dist < bestDist) {
                    bestDist = dist;
                    bestIdx = i;
                }
            }
            return bestIdx;
        },

        snapPointOctilinear(anchor, target) {
            const ax = Math.round(Number(anchor[0] !== undefined ? anchor[0] : anchor.x) * 2) / 2;
            const ay = Math.round(Number(anchor[1] !== undefined ? anchor[1] : anchor.y) * 2) / 2;
            const tx = Number(target[0] !== undefined ? target[0] : target.x);
            const ty = Number(target[1] !== undefined ? target[1] : target.y);
            const dx = tx - ax;
            const dy = ty - ay;
            const dist = Math.hypot(dx, dy);
            if (dist < 1.0) return [ax, ay];

            let deg = (Math.atan2(dy, dx) * 180 / Math.PI) % 360;
            if (deg < 0) deg += 360;
            // Limitar estrictamente a múltiplos de 45°: (0°, 45°, 90°, 135°, 180°, 225°, 270°, 315° y 360°/0°)
            const oct = Math.round(deg / 45) % 8;

            const dOrtho = Math.round(dist * 2) / 2;
            // En trazados de metro diagonales, para que no queden desalineadas, |dx| y |dy| deben ser exactamente iguales
            const dDiag = Math.round(((Math.abs(dx) + Math.abs(dy)) / 2) * 2) / 2;

            switch (oct) {
                case 0: // 0° Este (Horizontal derecha: dy = 0)
                    return [ax + dOrtho, ay];
                case 1: // 45° Sur-Este (Diagonal abajo-derecha: dx = dDiag, dy = dDiag)
                    return [ax + dDiag, ay + dDiag];
                case 2: // 90° Sur (Vertical abajo: dx = 0)
                    return [ax, ay + dOrtho];
                case 3: // 135° Sur-Oeste (Diagonal abajo-izquierda: -dx = dDiag, dy = dDiag)
                    return [ax - dDiag, ay + dDiag];
                case 4: // 180° Oeste (Horizontal izquierda: dy = 0)
                    return [ax - dOrtho, ay];
                case 5: // 225° Norte-Oeste (Diagonal arriba-izquierda: -dx = dDiag, -dy = dDiag)
                    return [ax - dDiag, ay - dDiag];
                case 6: // 270° Norte (Vertical arriba: dx = 0)
                    return [ax, ay - dOrtho];
                case 7: // 315° Norte-Este (Diagonal arriba-derecha: dx = dDiag, -dy = dDiag)
                    return [ax + dDiag, ay - dDiag];
                default:
                    return [Math.round(tx * 2) / 2, Math.round(ty * 2) / 2];
            }
        },

        snapWaypoint(prevPt, nextPt, mousePt) {
            const mx = Number(mousePt[0] !== undefined ? mousePt[0] : mousePt.x);
            const my = Number(mousePt[1] !== undefined ? mousePt[1] : mousePt.y);
            if (!prevPt) return [Math.round(mx * 2) / 2, Math.round(my * 2) / 2];

            const x0 = Number(prevPt[0] !== undefined ? prevPt[0] : prevPt.x);
            const y0 = Number(prevPt[1] !== undefined ? prevPt[1] : prevPt.y);

            if (!nextPt) {
                return this.snapPointOctilinear([x0, y0], [mx, my]);
            }

            const x1 = Number(nextPt[0] !== undefined ? nextPt[0] : nextPt.x);
            const y1 = Number(nextPt[1] !== undefined ? nextPt[1] : nextPt.y);

            const dx = x1 - x0;
            const dy = y1 - y0;

            const candidates = [];
            const addCandidate = (cx, cy, priority = 1.0) => {
                const rx = Math.round(cx * 2) / 2;
                const ry = Math.round(cy * 2) / 2;
                if (!candidates.some(c => Math.abs(c.x - rx) < 0.5 && Math.abs(c.y - ry) < 0.5)) {
                    candidates.push({ x: rx, y: ry, priority });
                }
            };

            // 1. Esquinas ortogonales puras a 90° / 180° (Dual-transit exacto):
            // Opción A: Horizontal saliendo de prev (y = y0), luego vertical hacia next (x = x1)
            addCandidate(x1, y0, 1.8);
            // Opción B: Vertical saliendo de prev (x = x0), luego horizontal hacia next (y = y1)
            addCandidate(x0, y1, 1.8);

            // 2. Trazos ortogonales-octilineales a 45° combinados con 90°/180° (Dual-transit exacto):
            const signX = Math.sign(dx) || 1;
            const signY = Math.sign(dy) || 1;
            const absDx = Math.abs(dx);
            const absDy = Math.abs(dy);

            if (absDx >= absDy) {
                // Diagonal 45° saliendo de prev, luego horizontal a next:
                addCandidate(x0 + signX * absDy, y1, 1.5);
                // Horizontal saliendo de prev, luego diagonal 45° a next:
                addCandidate(x1 - signX * absDy, y0, 1.5);
            }
            if (absDy >= absDx) {
                // Diagonal 45° saliendo de prev, luego vertical a next:
                addCandidate(x1, y0 + signY * absDx, 1.5);
                // Vertical saliendo de prev, luego diagonal 45° a next:
                addCandidate(x0, y1 - signY * absDx, 1.5);
            }

            // 3. Si las estaciones ya están alineadas en el mismo eje (dx < 1 o dy < 1):
            if (absDx < 1.0) {
                // Eje vertical: si el ratón está cerca, snap a la recta directa
                if (Math.abs(mx - x0) < 22.0) {
                    addCandidate(x0, Math.round(my * 2) / 2, 2.5);
                } else {
                    // Desvío simétrico a 45° en chevron
                    const halfH = absDy / 2;
                    addCandidate(x0 + halfH, (y0 + y1) / 2, 1.6);
                    addCandidate(x0 - halfH, (y0 + y1) / 2, 1.6);
                }
            } else if (absDy < 1.0) {
                // Eje horizontal: si el ratón está cerca, snap a la recta directa
                if (Math.abs(my - y0) < 22.0) {
                    addCandidate(Math.round(mx * 2) / 2, y0, 2.5);
                } else {
                    // Desvío simétrico a 45° en chevron
                    const halfW = absDx / 2;
                    addCandidate((x0 + x1) / 2, y0 + halfW, 1.6);
                    addCandidate((x0 + x1) / 2, y0 - halfW, 1.6);
                }
            }

            let best = null;
            let bestScore = Infinity;
            for (const cand of candidates) {
                const dist = Math.hypot(cand.x - mx, cand.y - my);
                const score = dist / (cand.priority || 1.0);
                if (score < bestScore) {
                    bestScore = score;
                    best = cand;
                }
            }

            return best ? [best.x, best.y] : [Math.round(mx * 2) / 2, Math.round(my * 2) / 2];
        },

        getStationNeighbors(stId) {
            const neighbors = [];
            const seen = new Set();
            for (const ln of NetworkStore.lines) {
                if (!Array.isArray(ln.stops)) continue;
                const stops = ln.stops;
                const n = stops.length;
                for (let i = 0; i < n; i++) {
                    if (stops[i].station_id === stId) {
                        if (i > 0) {
                            const pSt = NetworkStore.stationsById.get(stops[i - 1].station_id);
                            if (pSt && !seen.has(pSt.id)) {
                                seen.add(pSt.id);
                                neighbors.push({ station: pSt, lineCode: ln.code, isPrev: true });
                            }
                        } else if (ln.is_circular && n > 1) {
                            const pSt = NetworkStore.stationsById.get(stops[n - 1].station_id);
                            if (pSt && !seen.has(pSt.id)) {
                                seen.add(pSt.id);
                                neighbors.push({ station: pSt, lineCode: ln.code, isPrev: true });
                            }
                        }
                        if (i < n - 1) {
                            const nSt = NetworkStore.stationsById.get(stops[i + 1].station_id);
                            if (nSt && !seen.has(nSt.id)) {
                                seen.add(nSt.id);
                                neighbors.push({ station: nSt, lineCode: ln.code, isNext: true });
                            }
                        } else if (ln.is_circular && n > 1) {
                            const nSt = NetworkStore.stationsById.get(stops[0].station_id);
                            if (nSt && !seen.has(nSt.id)) {
                                seen.add(nSt.id);
                                neighbors.push({ station: nSt, lineCode: ln.code, isNext: true });
                            }
                        }
                    }
                }
            }
            for (const c of (NetworkStore.transferCorridors || [])) {
                const s1Id = Number(c.station1_id || c.from_station_id || c.fromStationId);
                const s2Id = Number(c.station2_id || c.to_station_id || c.toStationId);
                let oppId = null;
                if (s1Id === stId) oppId = s2Id;
                else if (s2Id === stId) oppId = s1Id;
                if (oppId && !seen.has(oppId)) {
                    const oppSt = NetworkStore.stationsById.get(oppId);
                    if (oppSt) {
                        seen.add(oppId);
                        neighbors.push({ station: oppSt, lineCode: "CORR", isCorridor: true });
                    }
                }
            }
            return neighbors;
        },

        getStationAutoAlignedCoords(st, rawX, rawY, snapThreshold = 18.0) {
            const rx = Number(rawX);
            const ry = Number(rawY);
            const neighborEntries = this.getStationNeighbors(st.id);
            if (!neighborEntries || neighborEntries.length === 0) {
                return [Math.round(rx * 2) / 2, Math.round(ry * 2) / 2];
            }

            const neighbors = neighborEntries.map(e => e.station);
            const candidates = [];

            const addCandidate = (cx, cy, label = "") => {
                const x = Math.round(Number(cx) * 2) / 2;
                const y = Math.round(Number(cy) * 2) / 2;
                if (!Number.isFinite(x) || !Number.isFinite(y)) return;
                if (!candidates.some(c => c.x === x && c.y === y)) {
                    candidates.push({ x, y, label });
                }
            };

            // 1. Rayos canónicos directos (0°, 45°, 90°, 135°, 180°, 225°, 270°, 315°) desde cada vecino
            for (const nb of neighbors) {
                const octPt = this.snapPointOctilinear([nb.x, nb.y], [rx, ry]);
                addCandidate(octPt[0], octPt[1], "direct_octilinear");
                addCandidate(nb.x, ry, "share_x");
                addCandidate(rx, nb.y, "share_y");
            }

            // 2. Analizar relaciones entre pares de vecinos (esquinas a 90°, diagonales y colineales)
            for (let i = 0; i < neighbors.length; i++) {
                for (let j = i + 1; j < neighbors.length; j++) {
                    const n1 = neighbors[i];
                    const n2 = neighbors[j];

                    // Esquinas ortogonales puras a 90°
                    addCandidate(n2.x, n1.y, "corner_90_a");
                    addCandidate(n1.x, n2.y, "corner_90_b");

                    // Colineal horizontal si n1 y n2 tienen Y idéntica o muy cercana
                    if (Math.abs(n1.y - n2.y) <= 12.0) {
                        const midY = (n1.y + n2.y) / 2;
                        addCandidate(rx, midY, "collinear_horiz");
                        addCandidate((n1.x + n2.x) / 2, midY, "collinear_horiz_mid");
                    }

                    // Colineal vertical si n1 y n2 tienen X idéntica o muy cercana
                    if (Math.abs(n1.x - n2.x) <= 12.0) {
                        const midX = (n1.x + n2.x) / 2;
                        addCandidate(midX, ry, "collinear_vert");
                        addCandidate(midX, (n1.y + n2.y) / 2, "collinear_vert_mid");
                    }

                    // Colineal diagonal a 45° si n1 y n2 tienen pendiente ~ 1 o -1
                    const ndx = n2.x - n1.x;
                    const ndy = n2.y - n1.y;
                    if (Math.abs(Math.abs(ndx) - Math.abs(ndy)) <= 12.0 && Math.abs(ndx) > 6.0) {
                        const m = (ndx * ndy > 0) ? 1 : -1;
                        const projX = (rx + n1.x + m * (ry - n1.y)) / 2;
                        const projY = n1.y + m * (projX - n1.x);
                        addCandidate(projX, projY, "collinear_diag");
                        addCandidate((n1.x + n2.x) / 2, (n1.y + n2.y) / 2, "collinear_diag_mid");
                    }
                }
            }

            // Función evaluadora: verifica cuántos vecinos están en ángulos estrictos (0°, 45°, 90°, 135°, ...)
            const isOctilinear = (x1, y1, x2, y2) => {
                const dx = Math.abs(x1 - x2);
                const dy = Math.abs(y1 - y2);
                if (dx < 0.001 || dy < 0.001) return true; // 0°, 90°, 180°, 270°
                return Math.abs(dx - dy) < 0.001; // 45°, 135°, 225°, 315°
            };

            let bestCandidate = null;
            let bestScore = -Infinity;

            for (const cand of candidates) {
                const dist = Math.hypot(cand.x - rx, cand.y - ry);
                if (snapThreshold !== null && dist > snapThreshold) {
                    continue;
                }

                let alignedNeighborsCount = 0;
                for (const nb of neighbors) {
                    if (isOctilinear(cand.x, cand.y, nb.x, nb.y)) {
                        alignedNeighborsCount++;
                    }
                }

                // Puntuación: dar enorme peso a tener el mayor número de vecinos perfectamente rectos/a 45°,
                // y como desempate la menor distancia a la posición deseada
                const score = (alignedNeighborsCount * 1000) - dist;
                if (score > bestScore) {
                    bestScore = score;
                    bestCandidate = cand;
                }
            }

            if (bestCandidate) {
                return [bestCandidate.x, bestCandidate.y];
            }

            return [Math.round(rx * 2) / 2, Math.round(ry * 2) / 2];
        },

        async persistSegmentWaypoints(stopObj, lineCode) {
            if (!stopObj || !stopObj.id) return;
            try {
                const res = await ApiClient.post(`/api/line-segments/${stopObj.id}/waypoints/`, {
                    waypoints: stopObj.waypoints || []
                });
                if (res && res.ok) {
                    const wps = res.data?.waypoints || res.waypoints;
                    if (Array.isArray(wps)) {
                        stopObj.waypoints = wps;
                    }
                    this.renderTracksAndStations();
                    this.renderEditHandles();
                }
            } catch (err) {
                console.error("Error al persistir waypoints:", err);
            }
            for (const tr of TrainSimulationEngine.trains) {
                if (!lineCode || tr.lineCode === lineCode) {
                    TrainSimulationEngine.updateTrainPositionGeometry(tr);
                }
            }
            if (NetworkStore.viewMode === "geo") {
                GeoMapEngine.renderGeoNetwork();
            }
        },

        async deleteWaypoint(lineCode, lsId, wpIdx) {
            const stopObj = this.findStopByLsId(lineCode, lsId);
            if (!stopObj || !Array.isArray(stopObj.waypoints)) return;
            const oldWaypoints = JSON.parse(JSON.stringify(stopObj.waypoints));
            stopObj.waypoints.splice(wpIdx, 1);
            HistoryManager.push({
                type: "waypoints",
                lsId: lsId,
                lineCode: lineCode,
                oldWaypoints: oldWaypoints,
                newWaypoints: JSON.parse(JSON.stringify(stopObj.waypoints)),
                description: `Eliminar vértice de Línea ${lineCode}`
            });
            this.renderTracksAndStations();
            this.renderEditHandles();
            await this.persistSegmentWaypoints(stopObj, lineCode);
            showToast(`Vértice eliminado del trazo de Línea ${lineCode}`);
        },

        async deleteCorridorWaypoint(corridorId, wpIdx) {
            const corrObj = NetworkStore.transferCorridorsById.get(corridorId);
            if (!corrObj || !Array.isArray(corrObj.waypoints)) return;
            corrObj.waypoints.splice(wpIdx, 1);
            const s1Id = Number(corrObj.station1_id || corrObj.from_station_id || corrObj.fromStationId);
            const s2Id = Number(corrObj.station2_id || corrObj.to_station_id || corrObj.toStationId);
            const st1 = NetworkStore.stationsById.get(s1Id);
            const st2 = NetworkStore.stationsById.get(s2Id);
            if (st1 && st2) {
                const distPx = this.computePolylineLength([[st1.x, st1.y], ...corrObj.waypoints, [st2.x, st2.y]]);
                const distM = Math.max(30, Math.round(distPx * 18.5));
                corrObj.distance_m = distM;
                corrObj.distance_meters = distM;
                corrObj.walking_minutes = Math.max(1, Math.round(distM / 75));
            }
            this.renderCorridors();
            this.renderEditHandles();
            await ApiClient.updateTransferCorridor({
                corridor_id: corridorId,
                waypoints: corrObj.waypoints
            });
            showToast("Vértice eliminado del pasillo de correspondencia");
        },

        renderEditHandles() {
            const g = document.getElementById("svgLayerEditHandles");
            if (!g) return;
            if (!NetworkStore.editMode) {
                g.innerHTML = "";
                return;
            }
            let html = "";
            // Vértices de los trazos (waypoints): Visibles en Modo Edición para manipular a conveniencia
            const activeLineCode = VisualEditorTools.getActiveLineCode();
            for (const line of NetworkStore.lines) {
                if (!this.isLineVisible(line)) continue;
                const isActiveLine = line.code === activeLineCode;
                for (const stop of (line.stops || [])) {
                    if (!this.isSegmentMatchingInfraFilter(stop)) continue;
                    const wps = Array.isArray(stop.waypoints) ? stop.waypoints : [];
                    wps.forEach((pt, wpIdx) => {
                        const sp = this.logicalToSvgCoords(pt[0], pt[1]);
                        const r = isActiveLine ? 8.0 : 6.4;
                        const strokeW = isActiveLine ? 2.8 : 2.0;
                        html += `
                            <circle class="svg-waypoint-handle"
                                data-line-code="${escapeHtml(line.code)}"
                                data-ls-id="${stop.id}"
                                data-wp-idx="${wpIdx}"
                                cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="${r}"
                                fill="${line.color}" stroke="#FFFFFF" stroke-width="${strokeW}">
                                <title>Vértice Línea ${escapeHtml(line.name)} (Arrastra para moldear a 45°/90° · Clic derecho o doble clic para eliminar)</title>
                            </circle>
                        `;
                    });
                }
            }

            // 3. Vértices de pasillos de correspondencia peatonal
            for (const corr of (NetworkStore.transferCorridors || [])) {
                const wps = Array.isArray(corr.waypoints) ? corr.waypoints : [];
                wps.forEach((pt, wpIdx) => {
                    const sp = this.logicalToSvgCoords(pt[0], pt[1]);
                    const isConst = corr.status === "construction";
                    html += `
                        <circle class="svg-corridor-waypoint-handle"
                            data-corridor-id="${escapeHtml(corr.id)}"
                            data-wp-idx="${wpIdx}"
                            cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="7.2"
                            fill="${isConst ? "#F59E0B" : "#475569"}" stroke="#FFFFFF" stroke-width="2.2">
                            <title>Vértice Pasillo ${escapeHtml(corr.id)} (Arrastra para moldear · Clic derecho o doble clic para eliminar)</title>
                        </circle>
                    `;
                });
            }
            g.innerHTML = html;
        },

        renderRubberBand(mouseSvgPt = null) {
            const g = document.getElementById("svgLayerRubberBand");
            if (!g) return;

            if (VisualEditorTools.activeTool !== "connect_segment" || !VisualEditorTools.segmentSourceStationId || !mouseSvgPt) {
                g.innerHTML = "";
                document.querySelectorAll(".svg-station-node.connect-target-hover").forEach(el => el.classList.remove("connect-target-hover"));
                return;
            }

            const st1 = NetworkStore.stationsById.get(VisualEditorTools.segmentSourceStationId);
            if (!st1) {
                g.innerHTML = "";
                return;
            }
            const sp1 = this.logicalToSvgCoords(st1.x, st1.y);

            // Detectar si está sobre una estación destino existente (snap a estación)
            let snapTarget = null;
            let hoveredStId = null;
            let closestDist = 28.0;

            for (const st of NetworkStore.stations) {
                if (st.id === st1.id) continue;
                const sp = this.logicalToSvgCoords(st.x, st.y);
                const dist = Math.hypot(sp.x - mouseSvgPt.x, sp.y - mouseSvgPt.y);
                if (dist < closestDist) {
                    closestDist = dist;
                    snapTarget = [sp.x, sp.y];
                    hoveredStId = st.id;
                }
            }

            document.querySelectorAll(".svg-station-node.connect-target-hover").forEach(el => el.classList.remove("connect-target-hover"));
            if (hoveredStId) {
                const hoveredEl = document.querySelector(`.svg-station-node[data-station-id="${hoveredStId}"]`);
                if (hoveredEl) hoveredEl.classList.add("connect-target-hover");
            }

            if (!snapTarget) {
                // Snap octilineal a 45°/90° respecto a st1
                snapTarget = this.snapPointOctilinear([sp1.x, sp1.y], [mouseSvgPt.x, mouseSvgPt.y]);
            }

            const targetSt = hoveredStId ? NetworkStore.stationsById.get(hoveredStId) : null;
            const lineCode = VisualEditorTools.detectLineForConnection(st1, targetSt);
            const ln = NetworkStore.linesByCode.get(lineCode);
            const strokeColor = ln ? ln.color : "#0055A4";

            g.innerHTML = `
                <line x1="${sp1.x.toFixed(1)}" y1="${sp1.y.toFixed(1)}" x2="${snapTarget[0].toFixed(1)}" y2="${snapTarget[1].toFixed(1)}"
                    stroke="${strokeColor}" stroke-width="8" opacity="0.25" stroke-linecap="round" />
                <line class="svg-rubber-band-line"
                    x1="${sp1.x.toFixed(1)}" y1="${sp1.y.toFixed(1)}" x2="${snapTarget[0].toFixed(1)}" y2="${snapTarget[1].toFixed(1)}"
                    stroke="${strokeColor}" stroke-width="4.5" stroke-dasharray="8,5" stroke-linecap="round" />
                <circle class="svg-rubber-band-point"
                    cx="${snapTarget[0]}" cy="${snapTarget[1]}" r="6.5"
                    fill="${strokeColor}" stroke="#FFFFFF" stroke-width="2.5" />
            `;
        },

        bindInteractionEvents() {
            // Zoom con rueda del ratón centrado en el puntero
            this.viewport.addEventListener("wheel", (e) => {
                e.preventDefault();
                const factor = e.deltaY > 0 ? 1.14 : 0.87;
                this.zoomBy(factor, e.clientX, e.clientY);
            }, { passive: false });

            // Clic derecho o doble clic sobre un vértice del trazo o pasillo para eliminarlo
            this.viewport.addEventListener("contextmenu", async (e) => {
                if (VisualEditorTools.activeTool === "connect_segment" || VisualEditorTools.activeTool === "add_corridor") {
                    e.preventDefault();
                    VisualEditorTools.cancel();
                    showToast("Trazado finalizado");
                    return;
                }
                if (!NetworkStore.editMode) return;
                const corrWpEl = e.target.closest(".svg-corridor-waypoint-handle");
                if (corrWpEl) {
                    e.preventDefault();
                    e.stopPropagation();
                    await this.deleteCorridorWaypoint(
                        corrWpEl.dataset.corridorId,
                        Number(corrWpEl.dataset.wpIdx)
                    );
                    return;
                }
                const wpEl = e.target.closest(".svg-waypoint-handle");
                if (wpEl) {
                    e.preventDefault();
                    e.stopPropagation();
                    this.deleteWaypoint(
                        wpEl.dataset.lineCode,
                        Number(wpEl.dataset.lsId),
                        Number(wpEl.dataset.wpIdx)
                    );
                }
            });

            this.viewport.addEventListener("dblclick", async (e) => {
                if (!NetworkStore.editMode) return;
                const corrWpEl = e.target.closest(".svg-corridor-waypoint-handle");
                if (corrWpEl) {
                    e.preventDefault();
                    e.stopPropagation();
                    await this.deleteCorridorWaypoint(
                        corrWpEl.dataset.corridorId,
                        Number(corrWpEl.dataset.wpIdx)
                    );
                    return;
                }
                const wpEl = e.target.closest(".svg-waypoint-handle");
                if (wpEl) {
                    e.preventDefault();
                    e.stopPropagation();
                    this.deleteWaypoint(
                        wpEl.dataset.lineCode,
                        Number(wpEl.dataset.lsId),
                        Number(wpEl.dataset.wpIdx)
                    );
                }
            });

            // Inicio de arrastre (Pan o Edición Cartográfica de trazo/estación/polígono/pasillo)
            this.viewport.addEventListener("pointerdown", (e) => {
                const corrWpEl = e.target.closest(".svg-corridor-waypoint-handle");
                const corrHitEl = e.target.closest(".corridor-hit-area");
                const wpEl = e.target.closest(".svg-waypoint-handle");
                const stEl = e.target.closest(".svg-station-node");
                const termBadgeEl = e.target.closest(".svg-terminal-badge");
                const tagEl = e.target.closest(".svg-station-tag");
                const trackHitEl = e.target.closest(".svg-track-hit");
                const trainEl = e.target.closest(".svg-train-group");

                // Herramientas activas del editor visual
                if (VisualEditorTools.activeTool === "add_station" && e.button === 0) {
                    e.stopPropagation();
                    const svgPt = this.clientToSvgCoords(e.clientX, e.clientY);
                    const trackHitEl = e.target.closest(".svg-track-hit");
                    if (trackHitEl) {
                        const lineCode = trackHitEl.dataset.lineCode;
                        const s1Id = Number(trackHitEl.dataset.s1Id);
                        const s2Id = Number(trackHitEl.dataset.s2Id);
                        VisualEditorTools.openNewStationModal(svgPt.x, svgPt.y, lineCode, { s1Id, s2Id });
                    } else {
                        VisualEditorTools.openNewStationModal(svgPt.x, svgPt.y);
                    }
                    return;
                }

                if (VisualEditorTools.activeTool === "connect_segment" && e.button === 0) {
                    e.stopPropagation();
                    if (stEl) {
                        const stId = Number(stEl.dataset.stationId);
                        VisualEditorTools.handleStationClickForSegment(stId);
                        return;
                    }
                    // Clic en lienzo vacío en modo trazado: crea y conecta nuevo punto estilo MetroMapMaker
                    const svgPt = this.clientToSvgCoords(e.clientX, e.clientY);
                    if (VisualEditorTools.segmentSourceStationId !== null) {
                        const st1 = NetworkStore.stationsById.get(VisualEditorTools.segmentSourceStationId);
                        const snapped = st1 ? this.snapPointOctilinear([st1.x, st1.y], [svgPt.x, svgPt.y]) : [svgPt.x, svgPt.y];
                        VisualEditorTools.createAndConnectNewStation(snapped[0], snapped[1]);
                    } else {
                        VisualEditorTools.createAndConnectNewStation(svgPt.x, svgPt.y);
                    }
                    return;
                }

                if (VisualEditorTools.activeTool === "add_correspondence" && stEl && e.button === 0) {
                    e.stopPropagation();
                    const stId = Number(stEl.dataset.stationId);
                    VisualEditorTools.handleStationClickForCorrespondence(stId);
                    return;
                }

                if (VisualEditorTools.activeTool === "add_corridor" && stEl && e.button === 0) {
                    e.stopPropagation();
                    const stId = Number(stEl.dataset.stationId);
                    VisualEditorTools.handleStationClickForCorridor(stId);
                    return;
                }

                if (NetworkStore.editMode && corrWpEl) {
                    e.stopPropagation();
                    const corrId = corrWpEl.dataset.corridorId;
                    const wpIdx = Number(corrWpEl.dataset.wpIdx);
                    if (e.button === 2 || e.altKey) {
                        this.deleteCorridorWaypoint(corrId, wpIdx);
                        return;
                    }
                    const corrObj = NetworkStore.transferCorridorsById.get(corrId);
                    if (corrObj) {
                        const s1Id = Number(corrObj.station1_id || corrObj.from_station_id || corrObj.fromStationId);
                        const s2Id = Number(corrObj.station2_id || corrObj.to_station_id || corrObj.toStationId);
                        this.dragTarget = {
                            type: "corridor_waypoint",
                            corridorId: corrId,
                            corrObj,
                            wpIdx,
                            s1Id,
                            s2Id,
                            oldWaypoints: JSON.parse(JSON.stringify(corrObj.waypoints || [])),
                            moved: false
                        };
                        this.viewport.setPointerCapture(e.pointerId);
                    }
                    return;
                }

                if (NetworkStore.editMode && wpEl) {
                    e.stopPropagation();
                    const lineCode = wpEl.dataset.lineCode;
                    const lsId = Number(wpEl.dataset.lsId);
                    const wpIdx = Number(wpEl.dataset.wpIdx);
                    if (e.button === 2 || e.altKey) {
                        this.deleteWaypoint(lineCode, lsId, wpIdx);
                        return;
                    }
                    const stopObj = this.findStopByLsId(lineCode, lsId);
                    if (stopObj) {
                        const oldWaypoints = JSON.parse(JSON.stringify(stopObj.waypoints || []));
                        let s2Id = null;
                        const ln = NetworkStore.linesByCode.get(lineCode);
                        if (ln && Array.isArray(ln.stops)) {
                            const sIdx = ln.stops.findIndex(s => s.id === lsId);
                            if (sIdx >= 0 && sIdx < ln.stops.length - 1) {
                                s2Id = ln.stops[sIdx + 1].station_id;
                            } else if (sIdx >= 0 && ln.is_circular) {
                                s2Id = ln.stops[0].station_id;
                            }
                        }
                        this.dragTarget = {
                            type: "waypoint",
                            lineCode,
                            lsId,
                            stopObj,
                            wpIdx,
                            s1Id: stopObj.station_id,
                            s2Id,
                            oldWaypoints,
                            moved: false
                        };
                        this.viewport.setPointerCapture(e.pointerId);
                    }
                    return;
                }

                if (NetworkStore.editMode && stEl && e.button === 0) {
                    const stId = Number(stEl.dataset.stationId);
                    if (e.shiftKey && NetworkStore.selectedStationId && NetworkStore.selectedStationId !== stId) {
                        e.stopPropagation();
                        VisualEditorTools.connectStationsDirectly(NetworkStore.selectedStationId, stId);
                        return;
                    }
                    e.stopPropagation();
                    const st = NetworkStore.stationsById.get(stId);
                    this.dragTarget = {
                        type: "station",
                        id: stId,
                        startX: st ? st.x : 0,
                        startY: st ? st.y : 0,
                        moved: false
                    };
                    this.viewport.setPointerCapture(e.pointerId);
                    return;
                }

                // Clic y arrastre sobre cualquier tramo de línea para crear y moldear un nuevo vértice
                if (NetworkStore.editMode && trackHitEl && e.button === 0) {
                    e.stopPropagation();
                    const lineCode = trackHitEl.dataset.lineCode;
                    const lsId = Number(trackHitEl.dataset.lsId);
                    const s1Id = Number(trackHitEl.dataset.s1Id);
                    const s2Id = Number(trackHitEl.dataset.s2Id);
                    const stopObj = this.findStopByLsId(lineCode, lsId);
                    if (stopObj) {
                        const svgPt = this.clientToSvgCoords(e.clientX, e.clientY);
                        const st1 = NetworkStore.stationsById.get(s1Id) || stopObj;
                        const st2 = NetworkStore.stationsById.get(s2Id) || stopObj;
                        if (!Array.isArray(stopObj.waypoints)) stopObj.waypoints = [];
                        const oldWaypoints = JSON.parse(JSON.stringify(stopObj.waypoints));

                        // Si ya existe al menos 1 vértice en este tramo, reutilizar el más cercano
                        // para evitar la formación de zigzags o acordeones de múltiples puntos
                        if (stopObj.waypoints.length >= 1) {
                            let closestWpIdx = 0;
                            let closestDist = Infinity;
                            stopObj.waypoints.forEach((wp, wIdx) => {
                                const d = Math.hypot(wp[0] - svgPt.x, wp[1] - svgPt.y);
                                if (d < closestDist) {
                                    closestDist = d;
                                    closestWpIdx = wIdx;
                                }
                            });
                            this.dragTarget = {
                                type: "waypoint",
                                lineCode,
                                lsId,
                                stopObj,
                                wpIdx: closestWpIdx,
                                s1Id,
                                s2Id,
                                oldWaypoints,
                                moved: true
                            };
                            this.viewport.setPointerCapture(e.pointerId);
                            return;
                        }

                        // Si el tramo era recto, crear exactamente un vértice ortogonal limpio a 90° o 45°
                        const snappedPt = this.snapWaypoint([st1.x, st1.y], [st2.x, st2.y], [svgPt.x, svgPt.y]);
                        stopObj.waypoints = [snappedPt];
                        this.renderTracksAndStations();
                        this.renderEditHandles();
                        this.dragTarget = {
                            type: "waypoint",
                            lineCode,
                            lsId,
                            stopObj,
                            wpIdx: 0,
                            s1Id,
                            s2Id,
                            oldWaypoints,
                            moved: true
                        };
                        this.viewport.setPointerCapture(e.pointerId);
                    }
                    return;
                }

                // Clic y arrastre sobre un pasillo de correspondencia para moldear vértice con snap
                if (NetworkStore.editMode && !VisualEditorTools.activeTool && corrHitEl && e.button === 0) {
                    const corrWrap = corrHitEl.closest(".svg-transfer-corridor");
                    const corrId = corrWrap?.dataset.corridorId;
                    const corrObj = corrId ? NetworkStore.transferCorridorsById.get(corrId) : null;
                    if (corrObj) {
                        e.stopPropagation();
                        const s1Id = Number(corrObj.station1_id || corrObj.from_station_id || corrObj.fromStationId);
                        const s2Id = Number(corrObj.station2_id || corrObj.to_station_id || corrObj.toStationId);
                        const st1 = NetworkStore.stationsById.get(s1Id);
                        const st2 = NetworkStore.stationsById.get(s2Id);
                        if (st1 && st2) {
                            const svgPt = this.clientToSvgCoords(e.clientX, e.clientY);
                            const logicalPt = this.svgToLogicalCoords(svgPt.x, svgPt.y);
                            if (!Array.isArray(corrObj.waypoints)) corrObj.waypoints = [];
                            const oldWaypoints = JSON.parse(JSON.stringify(corrObj.waypoints));
                            if (corrObj.waypoints.length >= 1) {
                                let closestWpIdx = 0;
                                let closestDist = Infinity;
                                corrObj.waypoints.forEach((wp, wIdx) => {
                                    const d = Math.hypot(wp[0] - logicalPt.x, wp[1] - logicalPt.y);
                                    if (d < closestDist) {
                                        closestDist = d;
                                        closestWpIdx = wIdx;
                                    }
                                });
                                this.dragTarget = {
                                    type: "corridor_waypoint",
                                    corridorId: corrId,
                                    corrObj,
                                    wpIdx: closestWpIdx,
                                    s1Id,
                                    s2Id,
                                    oldWaypoints,
                                    moved: true
                                };
                                this.viewport.setPointerCapture(e.pointerId);
                                return;
                            }
                            const snappedPt = this.snapWaypoint([st1.x, st1.y], [st2.x, st2.y], [logicalPt.x, logicalPt.y]);
                            corrObj.waypoints = [snappedPt];
                            this.renderCorridors();
                            this.renderEditHandles();
                            this.dragTarget = {
                                type: "corridor_waypoint",
                                corridorId: corrId,
                                corrObj,
                                wpIdx: 0,
                                s1Id,
                                s2Id,
                                oldWaypoints,
                                moved: true
                            };
                            this.viewport.setPointerCapture(e.pointerId);
                        }
                    }
                    return;
                }

                if (termBadgeEl) {
                    const stId = Number(termBadgeEl.dataset.stationId);
                    ControlCenterUI.selectStation(stId);
                    return;
                }

                if (tagEl) {
                    const stId = Number(tagEl.dataset.stationId);
                    ControlCenterUI.selectStation(stId);
                    return;
                }

                if (trainEl) {
                    const tId = trainEl.dataset.trainId;
                    ControlCenterUI.selectTrain(tId);
                    return;
                }

                if (stEl) {
                    const stId = Number(stEl.dataset.stationId);
                    ControlCenterUI.selectStation(stId);
                    return;
                }

                this.isPanning = true;
                this.viewport.classList.add("dragging");
                this.panBoundingRect = this.svg.getBoundingClientRect();
                this.panStart = {
                    x: e.clientX,
                    y: e.clientY,
                    vx: this.viewBox.x,
                    vy: this.viewBox.y
                };
                this.viewport.setPointerCapture(e.pointerId);
            });

            this.viewport.addEventListener("pointermove", (e) => {
                const svgPt = this.clientToSvgCoords(e.clientX, e.clientY);
                const lat = (19.420000 + ((1860.0 - svgPt.y) / 54.0) / 111.195080).toFixed(4);
                const lng = (-99.140000 + ((svgPt.x - 2120.0) / 54.0) / 104.868820).toFixed(4);
                const statusEl = document.getElementById("cursorCoordsDisplay");
                if (statusEl) {
                    statusEl.textContent = `Lienzo: X ${Math.round(svgPt.x)} · Y ${Math.round(svgPt.y)} (54 u/km) | Geo: ${lat}° N, ${lng}° O`;
                }

                if (VisualEditorTools.activeTool === "connect_segment" && VisualEditorTools.segmentSourceStationId !== null) {
                    this.renderRubberBand(svgPt);
                }

                if (this.dragTarget) {
                    const logicalPt = this.svgToLogicalCoords(svgPt.x, svgPt.y);
                    if (this.dragTarget.type === "station") {
                        const st = NetworkStore.stationsById.get(this.dragTarget.id);
                        if (st) {
                            const [targetX, targetY] = this.getStationAutoAlignedCoords(st, logicalPt.x, logicalPt.y, 18.0);
                            st.x = targetX;
                            st.y = targetY;
                            st.lat = Number(lat);
                            st.lng = Number(lng);
                            this.dragTarget.moved = true;
                            this.scheduleDragRender();
                        }
                    } else if (this.dragTarget.type === "waypoint") {
                        const { stopObj, wpIdx, s1Id, s2Id, lineCode } = this.dragTarget;
                        if (stopObj && Array.isArray(stopObj.waypoints) && stopObj.waypoints[wpIdx]) {
                            const st1 = NetworkStore.stationsById.get(stopObj.station_id || s1Id) || stopObj;
                            let st2 = null;
                            if (s2Id) {
                                st2 = NetworkStore.stationsById.get(s2Id);
                            }
                            if (!st2 && lineCode) {
                                const ln = NetworkStore.linesByCode.get(lineCode);
                                if (ln && Array.isArray(ln.stops)) {
                                    const sIdx = ln.stops.findIndex(s => s.id === stopObj.id);
                                    if (sIdx >= 0 && sIdx < ln.stops.length - 1) {
                                        st2 = NetworkStore.stationsById.get(ln.stops[sIdx + 1].station_id);
                                    } else if (sIdx >= 0 && ln.is_circular) {
                                        st2 = NetworkStore.stationsById.get(ln.stops[0].station_id);
                                    }
                                }
                            }
                            const prevAnchor = wpIdx > 0 ? stopObj.waypoints[wpIdx - 1] : (st1 ? [st1.x, st1.y] : null);
                            const nextAnchor = wpIdx < stopObj.waypoints.length - 1 ? stopObj.waypoints[wpIdx + 1] : (st2 ? [st2.x, st2.y] : null);

                            const nextPt = this.snapWaypoint(prevAnchor, nextAnchor, [logicalPt.x, logicalPt.y]);
                            stopObj.waypoints[wpIdx] = nextPt;
                            this.dragTarget.moved = true;
                            this.scheduleDragRender();
                        }
                    } else if (this.dragTarget.type === "corridor_waypoint") {
                        const { corrObj, wpIdx, s1Id, s2Id } = this.dragTarget;
                        if (corrObj && Array.isArray(corrObj.waypoints) && corrObj.waypoints[wpIdx]) {
                            const st1 = NetworkStore.stationsById.get(s1Id);
                            const st2 = NetworkStore.stationsById.get(s2Id);
                            const prevAnchor = wpIdx > 0 ? corrObj.waypoints[wpIdx - 1] : (st1 ? [st1.x, st1.y] : null);
                            const nextAnchor = wpIdx < corrObj.waypoints.length - 1 ? corrObj.waypoints[wpIdx + 1] : (st2 ? [st2.x, st2.y] : null);
                            corrObj.waypoints[wpIdx] = this.snapWaypoint(prevAnchor, nextAnchor, [logicalPt.x, logicalPt.y]);
                            this.dragTarget.moved = true;
                            this.scheduleDragRender();
                        }
                    }
                    return;
                }

                if (!this.isPanning) return;
                const rect = this.panBoundingRect || this.svg.getBoundingClientRect();
                const dx = (e.clientX - this.panStart.x) * (this.viewBox.w / rect.width);
                const dy = (e.clientY - this.panStart.y) * (this.viewBox.h / rect.height);
                this.viewBox.x = this.panStart.vx - dx;
                this.viewBox.y = this.panStart.vy - dy;
                this.applyViewBox();
            });

            const finishPointer = async () => {
                this.cancelDragRender();
                this.panBoundingRect = null;
                if (this.dragTarget) {
                    const target = this.dragTarget;
                    this.dragTarget = null;
                    if (target.type === "station") {
                        const st = NetworkStore.stationsById.get(target.id);
                        if (st) {
                            if (target.moved) {
                                this.renderTracksAndStations();
                                await ApiClient.post(`/api/stations/${st.id}/update/`, {
                                    name: st.name,
                                    x: st.x,
                                    y: st.y,
                                    lat: st.lat,
                                    lng: st.lng
                                });
                                HistoryManager.push({
                                    type: "move_station",
                                    stationId: st.id,
                                    oldX: target.startX,
                                    oldY: target.startY,
                                    newX: st.x,
                                    newY: st.y,
                                    description: `Mover estación "${st.name}"`
                                });
                                showToast(`Coordenadas de ${st.name} actualizadas (${st.x}, ${st.y})`);
                            }
                            ControlCenterUI.selectStation(st.id);
                        }
                    } else if (target.type === "waypoint") {
                        this.renderTracksAndStations();
                        this.renderEditHandles();
                        if (target.moved) {
                            HistoryManager.push({
                                type: "waypoints",
                                lsId: target.lsId,
                                lineCode: target.lineCode,
                                oldWaypoints: target.oldWaypoints || [],
                                newWaypoints: JSON.parse(JSON.stringify(target.stopObj.waypoints || [])),
                                description: `Moldear trazo de Línea ${target.lineCode}`
                            });
                        }
                        await this.persistSegmentWaypoints(target.stopObj, target.lineCode);
                        showToast(`Trazo de Línea ${target.lineCode} moldeado y guardado`);
                    } else if (target.type === "corridor_waypoint") {
                        const { corrObj, corridorId, s1Id, s2Id, moved } = target;
                        const st1 = NetworkStore.stationsById.get(s1Id);
                        const st2 = NetworkStore.stationsById.get(s2Id);
                        if (corrObj && st1 && st2) {
                            const distPx = this.computePolylineLength([[st1.x, st1.y], ...(corrObj.waypoints || []), [st2.x, st2.y]]);
                            const distM = Math.max(30, Math.round(distPx * 18.5));
                            corrObj.distance_m = distM;
                            corrObj.distance_meters = distM;
                            corrObj.walking_minutes = Math.max(1, Math.round(distM / 75));
                        }
                        this.renderCorridors();
                        this.renderEditHandles();
                        if (moved && corrObj) {
                            await ApiClient.updateTransferCorridor({
                                corridor_id: corridorId,
                                waypoints: corrObj.waypoints || []
                            });
                            showToast(`Pasillo de correspondencia moldeado y auto-alineado`);
                        }
                    }
                }
                this.isPanning = false;
                this.viewport.classList.remove("dragging");
            };

            this.viewport.addEventListener("pointerup", finishPointer);
            this.viewport.addEventListener("pointercancel", finishPointer);
        }
    };

    // =========================================================================
    // 4. MOTOR DE VISTA GEOGRÁFICA ALTERNATIVA (Leaflet)
    // =========================================================================
    const GeoMapEngine = {
        map: null,
        tileLayer: null,
        layerGroup: null,
        trainLayerGroup: null,

        getTileUrlForTheme(theme = "light") {
            return theme === "dark"
                ? "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
                : "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png";
        },

        syncThemeTiles(theme = null) {
            if (!this.map) return;
            const currentTheme = theme || document.documentElement.getAttribute("data-theme") || "light";
            const url = this.getTileUrlForTheme(currentTheme);
            if (this.tileLayer && typeof this.tileLayer.setUrl === "function") {
                this.tileLayer.setUrl(url);
            }
        },

        init() {
            if (this.map || typeof L === "undefined") return;
            this.map = L.map("leafletGeoMap", {
                center: [19.4200, -99.1400],
                zoom: 11,
                zoomControl: false
            });

            const currentTheme = document.documentElement.getAttribute("data-theme") || "light";
            // Capa base cartográfica adaptable a Modo Claro / Modo Oscuro
            this.tileLayer = L.tileLayer(this.getTileUrlForTheme(currentTheme), {
                attribution: "&copy; OpenStreetMap &copy; CARTO · SIMMA Geoespacial (54 u/km)",
                subdomains: "abcd",
                maxZoom: 19
            }).addTo(this.map);

            this.layerGroup = L.layerGroup().addTo(this.map);
            this.trainLayerGroup = L.layerGroup().addTo(this.map);
        },

        renderGeoNetwork() {
            this.init();
            if (!this.map) return;
            this.layerGroup.clearLayers();
            this.trainLayerGroup.clearLayers();
            TrainSimulationEngine.geoTrainMarkers.clear();

            // Líneas y estaciones en coordenadas (lat, lng)
            const ringAGeo = SchematicMapEngine.getLineARingGeometry();
            const sharedGeoMap = SchematicMapEngine.computeSharedEdgeMap();
            const geoScale = NetworkStore.trackWidthScale || 1.0;
            const toGeoLatLng = (lx, ly) => [
                19.420000 + ((1860.0 - ly) / 54.0) / 111.195080,
                -99.140000 + ((lx - 2120.0) / 54.0) / 104.868820
            ];
            const offsetLogicalPts = (pts, offsetPx) => SchematicMapEngine.offsetPolylinePoints(pts, offsetPx);

            for (const line of NetworkStore.lines) {
                if (!SchematicMapEngine.isLineVisible(line)) continue;
                const isBrtLine = line.network_type === "bus_articulado";
                const gBase = line.code === "A" ? 9.5 : (line.line_subtype === "alimentadora" ? 6.2 : 7.4);
                const branches = new Map();
                for (const stop of line.stops) {
                    const bKey = stop.branch || "main";
                    if (!branches.has(bKey)) branches.set(bKey, []);
                    branches.get(bKey).push(stop);
                }
                for (const [bName, stops] of branches.entries()) {
                    const n = stops.length;
                    if (n < 2) continue;
                    const limit = (line.is_circular && bName === "main") ? n : n - 1;
                    for (let i = 0; i < limit; i++) {
                        const s1 = stops[i];
                        const s2 = stops[(i + 1) % n];
                        if (!SchematicMapEngine.isSegmentMatchingInfraFilter(s1)) continue;
                        const st1 = NetworkStore.stationsById.get(normStationId(s1.station_id)) || s1;
                        const st2 = NetworkStore.stationsById.get(normStationId(s2.station_id)) || s2;
                        const concPts = SchematicMapEngine.getSegmentConcentricArcPoints(line, bName, stops, i, ringAGeo);
                        const wps = concPts ? [] : sanitizeWaypoints(s1.waypoints);
                        const midPts = concPts ? concPts.slice(1, -1) : wps;
                        const logicalSegPts = [[st1.x, st1.y], ...midPts, [st2.x, st2.y]];

                        const edgeKey = SchematicMapEngine.canonicalEdgeKey(s1.station_id, s2.station_id);
                        const sharedLayout = !concPts
                            ? SchematicMapEngine.resolveSharedEdgeLayout(sharedGeoMap, edgeKey, line, bName, i, s1, s2, wps, geoScale)
                            : null;
                        const explicitSplit = (!concPts && (!sharedLayout || !sharedLayout.isMetroBrtSplit))
                            ? SchematicMapEngine.getExplicitMetroBrtSplit(line, bName, s1, s2)
                            : null;
                        const isConstSeg = s1.segment_status === "construction" || s2.segment_status === "construction";

                        if (sharedLayout && sharedLayout.isMetroBrtSplit) {
                            const halfPts = offsetLogicalPts(logicalSegPts, sharedLayout.offset * 0.9);
                            L.polyline(halfPts.map(p => toGeoLatLng(p[0], p[1])), {
                                color: line.color,
                                weight: Math.max(3.5, gBase * 0.58 * geoScale),
                                opacity: isConstSeg ? 0.78 : 0.96,
                                dashArray: (isBrtLine || isConstSeg) ? "6, 5" : null
                            }).addTo(this.layerGroup);
                        } else if (explicitSplit) {
                            const metroSide = explicitSplit.swapSides ? 1 : -1;
                            const brtSide = -metroSide;
                            const shift = 4.2 * geoScale;
                            const mPts = offsetLogicalPts(logicalSegPts, metroSide * shift);
                            const bPts = offsetLogicalPts(logicalSegPts, brtSide * shift);
                            const halfWeight = Math.max(3.5, gBase * 0.58 * geoScale);
                            L.polyline(mPts.map(p => toGeoLatLng(p[0], p[1])), {
                                color: explicitSplit.metroLine.color,
                                weight: halfWeight,
                                opacity: isConstSeg ? 0.78 : 0.96,
                                dashArray: isConstSeg ? "6, 5" : null
                            }).addTo(this.layerGroup);
                            L.polyline(bPts.map(p => toGeoLatLng(p[0], p[1])), {
                                color: explicitSplit.brtLine.color,
                                weight: halfWeight,
                                opacity: isConstSeg ? 0.78 : 0.96,
                                dashArray: "6, 5"
                            }).addTo(this.layerGroup);
                        } else {
                            const segPts = (sharedLayout && !sharedLayout.isMetroBrtSplit)
                                ? offsetLogicalPts(logicalSegPts, sharedLayout.offset)
                                : logicalSegPts;
                            L.polyline(segPts.map(p => toGeoLatLng(p[0], p[1])), {
                                color: line.color,
                                weight: gBase * geoScale,
                                opacity: isConstSeg ? 0.78 : 0.94,
                                dashArray: (isBrtLine || isConstSeg) ? "8, 6" : null
                            }).addTo(this.layerGroup);
                        }
                    }
                }
            }

            for (const st of NetworkStore.stations) {
                const constSummary = SchematicMapEngine.getStationConstructionSummary(st);
                const isConstGeo = constSummary.hasAnyConst;
                const marker = L.circleMarker([st.lat, st.lng], {
                    radius: st.is_transfer ? 6.2 : 4.2,
                    fillColor: isConstGeo ? "#FEF3C7" : (st.is_premium_stop ? "#facc15" : "#ffffff"),
                    color: isConstGeo ? "#D97706" : "#0f172a",
                    weight: 2.2,
                    fillOpacity: 1
                }).bindTooltip(`${st.name} (${st.lines.join("/")})${constSummary.isWholeStationConst ? " · En Construcción" : (constSummary.hasPartialConst ? ` · En Construcción (${constSummary.constLines.join(", ")})` : "")}`);
                marker.on("click", () => ControlCenterUI.selectStation(st.id));
                marker.addTo(this.layerGroup);

                if (Array.isArray(st.terminal_lines) && st.terminal_lines.length > 0) {
                    st.terminal_lines.forEach((tCode, idx) => {
                        const tLine = NetworkStore.linesByCode.get(tCode);
                        if (!tLine || !SchematicMapEngine.isLineVisible(tLine)) return;
                        const fg = getBadgeTextColor(tLine.color, "#FFFFFF");
                        const wPx = tCode.length >= 2 ? 22 : 19;
                        const icon = L.divIcon({
                            className: "",
                            html: `<div class="geo-terminal-icon" style="width:${wPx}px;height:19px;background:${tLine.color};color:${fg};">${escapeHtml(tCode)}</div>`,
                            iconSize: [wPx, 19],
                            iconAnchor: [-7 - idx * (wPx + 2), 9]
                        });
                        const tm = L.marker([st.lat, st.lng], { icon }).bindTooltip(`Terminal ${tLine.name}: ${st.name}`);
                        tm.on("click", () => ControlCenterUI.selectStation(st.id));
                        tm.addTo(this.layerGroup);
                    });
                }
            }

            // 3. Marcadores de trenes y autobuses articulados BRT en movimiento
            for (const train of TrainSimulationEngine.trains) {
                let m = null;
                if (train.networkType === "bus_articulado") {
                    const icon = L.divIcon({
                        className: "geo-brt-marker-wrap",
                        html: `<div class="geo-brt-pill" style="background:${train.color};color:${train.textColor || "#FFFFFF"};">${escapeHtml(train.lineCode)}</div>`,
                        iconSize: [24, 13],
                        iconAnchor: [12, 6]
                    });
                    m = L.marker([train.lat, train.lng], { icon }).bindTooltip(`${train.id} · BRT Biarticulado (${train.lineName})`);
                } else {
                    m = L.circleMarker([train.lat, train.lng], {
                        radius: train.isPremium ? 6.5 : 5,
                        fillColor: train.color,
                        color: train.isPremium ? "#facc15" : "#ffffff",
                        weight: 2,
                        fillOpacity: 1
                    }).bindTooltip(`${train.id} · ${train.lineName}`);
                }
                m.on("click", () => ControlCenterUI.selectTrain(train.id));
                if (TrainSimulationEngine.isTrainVisibleOnMap(train)) {
                    m.addTo(this.trainLayerGroup);
                }
                TrainSimulationEngine.geoTrainMarkers.set(train.id, m);
            }

            setTimeout(() => this.map.invalidateSize(), 60);
        },

        syncTrainsGeo() {
            if (!this.map || !this.trainLayerGroup) return;
            for (const train of TrainSimulationEngine.trains) {
                const m = TrainSimulationEngine.geoTrainMarkers.get(train.id);
                if (!m) continue;
                const visible = TrainSimulationEngine.isTrainVisibleOnMap(train);
                if (!visible) {
                    if (typeof this.trainLayerGroup.hasLayer === "function" ? this.trainLayerGroup.hasLayer(m) : true) {
                        this.trainLayerGroup.removeLayer(m);
                    }
                    continue;
                }
                if (typeof this.trainLayerGroup.hasLayer === "function" && !this.trainLayerGroup.hasLayer(m)) {
                    m.addTo(this.trainLayerGroup);
                }
                m.setLatLng([train.lat, train.lng]);
            }
        }
    };

    // =========================================================================
    // 5. PLANO TÉCNICO DE INGENIERÍA Y ARQUITECTURA (Corte Transversal SVG)
    // =========================================================================
    const BlueprintRenderer = {
        renderCrossSectionSvg(station) {
            const infra = station.infrastructure_type;
            const depth = station.depth_meters;
            const psdText = station.has_psd ? "PSD / APG Activas" : "Andén Abierto";
            const platCount = station.platform_count || 2;

            //Genera un plano técnico CAD/azulado distinto para Subterráneo, Túnel Profundo, Superficial y Viaducto Elevado
            if (infra === "tunel_profundo") {
                return `
                <svg viewBox="0 0 360 155" width="100%" height="155" aria-label="Plano de ingeniería túnel profundo">
                    <rect width="360" height="155" fill="#071120" rx="4"/>
                    <!-- Nivel de calle -->
                    <line x1="10" y1="22" x2="350" y2="22" stroke="#38bdf8" stroke-width="1.5" stroke-dasharray="4 3"/>
                    <text x="16" y="16" fill="#7dd3fc" font-size="9" font-family="monospace">NIVEL CALZADA (0,00 m) · LUMBRERA DE VENTILACIÓN</text>
                    <!-- Lumbreras verticales y escaleras de gran profundidad -->
                    <rect x="75" y="22" width="22" height="72" fill="none" stroke="#38bdf8" stroke-width="1.2"/>
                    <rect x="263" y="22" width="22" height="72" fill="none" stroke="#38bdf8" stroke-width="1.2"/>
                    <line x1="86" y1="22" x2="86" y2="94" stroke="#38bdf8" stroke-dasharray="2 3"/>
                    <line x1="274" y1="22" x2="274" y2="94" stroke="#38bdf8" stroke-dasharray="2 3"/>
                    <!-- Bóveda circular TBM de gran profundidad -->
                    <circle cx="180" cy="105" r="42" fill="#0c1e38" stroke="#8b5cf6" stroke-width="3"/>
                    <circle cx="180" cy="105" r="38" fill="none" stroke="#38bdf8" stroke-width="1" stroke-dasharray="5 3"/>
                    <!-- Andenes y vías dentro del escudo -->
                    <rect x="146" y="108" width="68" height="7" fill="#38bdf8" fill-opacity="0.35" stroke="#7dd3fc"/>
                    <rect x="150" y="96" width="22" height="12" fill="none" stroke="#facc15" stroke-width="1.4"/>
                    <rect x="188" y="96" width="22" height="12" fill="none" stroke="#facc15" stroke-width="1.4"/>
                    <!-- Cárcamo de bombeo N+2 bajo clave inferior -->
                    <rect x="168" y="132" width="24" height="10" fill="#0284c7" fill-opacity="0.4" stroke="#38bdf8"/>
                    <text x="180" y="80" fill="#e0f2fe" font-size="9" font-family="monospace" text-anchor="middle">COTA DE VÍA: ${depth} m · ${platCount} ANDENES (${psdText})</text>
                </svg>`;
            }

            if (infra === "elevado") {
                return `
                <svg viewBox="0 0 360 155" width="100%" height="155" aria-label="Plano de ingeniería viaducto elevado">
                    <rect width="360" height="155" fill="#071120" rx="4"/>
                    <!-- Cubierta aerodinámica del viaducto -->
                    <path d="M 55 34 Q 180 12 305 34" fill="none" stroke="#f59e0b" stroke-width="2.2"/>
                    <!-- Trabe cajón prefabricada -->
                    <polygon points="65,64 295,64 270,84 90,84" fill="#0c1e38" stroke="#f59e0b" stroke-width="2"/>
                    <!-- Vías y puertas PSD sobre el viaducto -->
                    <rect x="85" y="54" width="48" height="10" fill="#38bdf8" fill-opacity="0.3" stroke="#7dd3fc"/>
                    <rect x="227" y="54" width="48" height="10" fill="#38bdf8" fill-opacity="0.3" stroke="#7dd3fc"/>
                    <rect x="142" y="46" width="32" height="18" fill="none" stroke="#facc15" stroke-width="1.5"/>
                    <rect x="186" y="46" width="32" height="18" fill="none" stroke="#facc15" stroke-width="1.5"/>
                    <!-- Columna central sismorresistente y zapata -->
                    <rect x="162" y="84" width="36" height="50" fill="#0c1e38" stroke="#38bdf8" stroke-width="1.8"/>
                    <line x1="15" y1="134" x2="345" y2="134" stroke="#38bdf8" stroke-width="1.5"/>
                    <text x="180" y="147" fill="#7dd3fc" font-size="9" font-family="monospace" text-anchor="middle">GÁLIBO VIAL +${Math.abs(depth || 8.5)} m · DISIPADORES SÍSMICOS · ${psdText}</text>
                </svg>`;
            }

            if (infra === "superficial") {
                return `
                <svg viewBox="0 0 360 155" width="100%" height="155" aria-label="Plano de ingeniería tramo superficial">
                    <rect width="360" height="155" fill="#071120" rx="4"/>
                    <!-- Pasarela peatonal elevada de acceso universal -->
                    <rect x="70" y="24" width="220" height="12" fill="#0c1e38" stroke="#38bdf8" stroke-width="1.4"/>
                    <line x1="95" y1="36" x2="95" y2="105" stroke="#38bdf8" stroke-width="1.4"/>
                    <line x1="265" y1="36" x2="265" y2="105" stroke="#38bdf8" stroke-width="1.4"/>
                    <!-- Superficie de rodamiento a nivel 0.00 m -->
                    <line x1="15" y1="105" x2="345" y2="105" stroke="#22c55e" stroke-width="2"/>
                    <!-- Muros de confinamiento y plataformas -->
                    <rect x="75" y="92" width="44" height="13" fill="#22c55e" fill-opacity="0.3" stroke="#7dd3fc"/>
                    <rect x="241" y="92" width="44" height="13" fill="#22c55e" fill-opacity="0.3" stroke="#7dd3fc"/>
                    <rect x="132" y="82" width="40" height="23" fill="none" stroke="#facc15" stroke-width="1.5"/>
                    <rect x="188" y="82" width="40" height="23" fill="none" stroke="#facc15" stroke-width="1.5"/>
                    <text x="180" y="132" fill="#7dd3fc" font-size="9" font-family="monospace" text-anchor="middle">NIVEL DE CALZADA (0,00 m) · COLECTOR PLUVIAL LATERAL · ${platCount} ANDENES</text>
                </svg>`;
            }

            // Por defecto: Subterráneo (Cajón Cortar y Cubrir / Trinchera, incluyendo 6 andenes en Línea A)
            const isSixPlatforms = station.platform_type === "seis_andenes" || platCount === 6;
            return `
            <svg viewBox="0 0 360 155" width="100%" height="155" aria-label="Plano de ingeniería cajón subterráneo">
                <rect width="360" height="155" fill="#071120" rx="4"/>
                <line x1="12" y1="22" x2="348" y2="22" stroke="#38bdf8" stroke-width="1.5" stroke-dasharray="5 3"/>
                <text x="18" y="15" fill="#7dd3fc" font-size="9" font-family="monospace">NIVEL CALLE (0,00 m) · VESTÍBULO Y ACCESOS PMR</text>
                <!-- Cajón estructural cortar y cubrir -->
                <rect x="34" y="42" width="292" height="92" fill="#0c1e38" stroke="#38bdf8" stroke-width="2.2"/>
                <!-- Nivel Mezzanine -->
                <line x1="34" y1="72" x2="326" y2="72" stroke="#38bdf8" stroke-width="1" stroke-dasharray="4 3"/>
                ${isSixPlatforms ? `
                    <!-- 6 Andenes Línea A (2 Ordinario + 2 Premium + 2 Reserva) -->
                    <rect x="44" y="108" width="32" height="12" fill="#facc15" fill-opacity="0.35" stroke="#facc15"/>
                    <rect x="92" y="108" width="32" height="12" fill="#38bdf8" fill-opacity="0.35" stroke="#7dd3fc"/>
                    <rect x="140" y="108" width="32" height="12" fill="#facc15" fill-opacity="0.35" stroke="#facc15"/>
                    <rect x="188" y="108" width="32" height="12" fill="#38bdf8" fill-opacity="0.35" stroke="#7dd3fc"/>
                    <rect x="236" y="108" width="32" height="12" fill="#64748b" fill-opacity="0.35" stroke="#94a3b8"/>
                    <rect x="282" y="108" width="32" height="12" fill="#64748b" fill-opacity="0.35" stroke="#94a3b8"/>
                    <text x="180" y="96" fill="#facc15" font-size="8.5" font-family="monospace" text-anchor="middle">6 ANDENES LÍNEA A: 2 ORDINARIO (150s) + 2 PREMIUM (300s) + 2 RESERVA</text>
                ` : `
                    <rect x="52" y="106" width="66" height="14" fill="#38bdf8" fill-opacity="0.35" stroke="#7dd3fc"/>
                    <rect x="242" y="106" width="66" height="14" fill="#38bdf8" fill-opacity="0.35" stroke="#7dd3fc"/>
                    <rect x="130" y="92" width="44" height="26" fill="none" stroke="#facc15" stroke-width="1.6"/>
                    <rect x="186" y="92" width="44" height="26" fill="none" stroke="#facc15" stroke-width="1.6"/>
                `}
                <text x="180" y="147" fill="#7dd3fc" font-size="9" font-family="monospace" text-anchor="middle">CAJÓN SUBTERRÁNEO (${depth} m) · ${psdText} · HVAC + CÁRCAMO</text>
            </svg>`;
        },

        // --- Primitivas estilo enesozturk/dimensional-drawing (adaptables a tema claro y oscuro) ---
        _dimH(x1, x2, y, label) {
            const mx = (x1 + x2) / 2;
            const bw = Math.max(26, label.length * 5.6 + 8);
            return `
                <line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="var(--dim-muted, #767676)" stroke-width="0.9"/>
                <polygon points="${x1},${y} ${x1 + 5},${y - 2.2} ${x1 + 5},${y + 2.2}" fill="var(--dim-muted, #767676)"/>
                <polygon points="${x2},${y} ${x2 - 5},${y - 2.2} ${x2 - 5},${y + 2.2}" fill="var(--dim-muted, #767676)"/>
                <rect x="${mx - bw / 2}" y="${y - 6.5}" width="${bw}" height="13" fill="var(--dim-bg, #ffffff)"/>
                <text class="svg-mono" x="${mx}" y="${y + 3}" fill="var(--dim-ink, #111111)" font-size="8.5" font-weight="700" text-anchor="middle">${escapeHtml(label)}</text>
            `;
        },

        _dimV(y1, y2, x, label, side = "right") {
            const my = (y1 + y2) / 2;
            const tx = side === "right" ? x + 5 : x - 5;
            const anchor = side === "right" ? "start" : "end";
            return `
                <line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}" stroke="var(--dim-muted, #767676)" stroke-width="0.9"/>
                <polygon points="${x},${y1} ${x - 2.2},${y1 + 5} ${x + 2.2},${y1 + 5}" fill="var(--dim-muted, #767676)"/>
                <polygon points="${x},${y2} ${x - 2.2},${y2 - 5} ${x + 2.2},${y2 - 5}" fill="var(--dim-muted, #767676)"/>
                <text class="svg-mono" x="${tx}" y="${my + 3}" fill="var(--dim-ink, #111111)" font-size="8.5" font-weight="700" text-anchor="${anchor}">${escapeHtml(label)}</text>
            `;
        },

        renderDimensionalLineArchitectureSvg(archType = "cut_and_cover", station = null) {
            const defs = `
                <defs>
                    <pattern id="dimHatch45" width="8" height="8" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">
                        <line x1="0" y1="0" x2="0" y2="8" stroke="#d4d4d8" stroke-width="1"/>
                    </pattern>
                </defs>
            `;
            const trackPair = (lx, rx, ry) => [lx, rx].map(tx => `
                <line x1="${tx}" y1="${ry - 34}" x2="${tx}" y2="${ry + 6}" stroke="#767676" stroke-width="0.8" stroke-dasharray="5 2.5 1.5 2.5"/>
                <rect x="${tx - 9}" y="${ry - 3}" width="3" height="3" fill="#111111"/>
                <rect x="${tx + 6}" y="${ry - 3}" width="3" height="3" fill="#111111"/>
                <rect x="${tx - 15}" y="${ry - 31}" width="30" height="28" rx="3" fill="none" stroke="#444444" stroke-width="1" stroke-dasharray="3 2"/>
            `).join("");

            let body = "";
            let meta = {
                code: "ARQ-01",
                title: "SUBTERRÁNEO · CAJÓN CORTAR Y CUBRIR (CUT-AND-COVER)",
                vars: [
                    ["G0", "1435 mm · Trocha UIC"],
                    ["W_box", "2·Wt + Wp + 2·tw"],
                    ["H1", "Hm + Hp + 2·ts"],
                ]
            };

            if (archType === "natm_austrian") {
                meta = {
                    code: "ARQ-02",
                    title: "SUBTERRÁNEO · MÉTODO AUSTRIACO (NATM)",
                    vars: [
                        ["H_natm", "R1 + R2 + ts"],
                        ["W_natm", "2·R1 + 2·ts"],
                        ["tp / Lb", "Shotcrete + Bulones radiales"],
                    ]
                };
                body = `
                    <line x1="20" y1="26" x2="340" y2="26" stroke="#111111" stroke-width="1.2" stroke-dasharray="5 3"/>
                    <text x="24" y="20" fill="#52525b" font-size="8" font-family="monospace">ROCK MASS · SEQUENTIAL EXCAVATION</text>
                    <line x1="95" y1="76" x2="72" y2="54" stroke="#767676" stroke-width="1" stroke-dasharray="3 2"/>
                    <line x1="180" y1="48" x2="180" y2="30" stroke="#767676" stroke-width="1" stroke-dasharray="3 2"/>
                    <line x1="265" y1="76" x2="288" y2="54" stroke="#767676" stroke-width="1" stroke-dasharray="3 2"/>
                    <path d="M 88 122 A 92 72 0 1 1 272 122 L 260 156 Q 180 172 100 156 Z" fill="url(#dimHatch45)" stroke="#111111" stroke-width="1.6"/>
                    <path d="M 102 122 A 78 58 0 1 1 258 122 L 248 148 Q 180 160 112 148 Z" fill="#ffffff" stroke="#111111" stroke-width="1.4"/>
                    <rect x="114" y="136" width="132" height="10" fill="#f4f4f5" stroke="#111111" stroke-width="1.1"/>
                    <rect x="154" y="120" width="52" height="16" fill="#e4e4e7" stroke="#111111" stroke-width="1.1"/>
                    ${trackPair(132, 228, 136)}
                    ${this._dimH(88, 272, 182, "W_natm = 2·R1 + 2·ts")}
                    ${this._dimV(50, 166, 286, "H_natm")}
                `;
            } else if (archType === "barcelona_solution") {
                meta = {
                    code: "ARQ-03",
                    title: "SUBTERRÁNEO · SOLUCIÓN BARCELONA (3 ANDENES / 2 VÍAS)",
                    vars: [
                        ["W_bcn", "2·W_lat + 2·Wt + W_isl"],
                        ["FLUJO", "Andén central (Subida) · Laterales (Bajada)"],
                        ["G0", "1435 mm · Vías centrales"],
                    ]
                };
                body = `
                    <line x1="20" y1="24" x2="340" y2="24" stroke="#111111" stroke-width="1.2" stroke-dasharray="5 3"/>
                    <text x="24" y="18" fill="#52525b" font-size="8" font-family="monospace">BARCELONA SOLUTION · SEPARATED BOARDING/ALIGHTING</text>
                    <rect x="34" y="52" width="292" height="110" rx="14" fill="url(#dimHatch45)" stroke="#111111" stroke-width="1.6"/>
                    <rect x="46" y="64" width="268" height="86" rx="8" fill="#ffffff" stroke="#111111" stroke-width="1.2"/>
                    <rect x="46" y="132" width="48" height="18" fill="#e4e4e7" stroke="#111111" stroke-width="1.1"/>
                    <rect x="150" y="132" width="60" height="18" fill="#d4d4d8" stroke="#111111" stroke-width="1.1"/>
                    <rect x="266" y="132" width="48" height="18" fill="#e4e4e7" stroke="#111111" stroke-width="1.1"/>
                    <text x="70" y="144" fill="#111111" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">ALIGHT</text>
                    <text x="180" y="144" fill="#111111" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">BOARD (ISL)</text>
                    <text x="290" y="144" fill="#111111" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">ALIGHT</text>
                    ${trackPair(120, 240, 150)}
                    ${this._dimH(46, 94, 42, "W_lat")}
                    ${this._dimH(150, 210, 42, "W_isl")}
                    ${this._dimH(34, 326, 180, "W_bcn = 2·W_lat + 2·Wt + W_isl")}
                `;
            } else if (archType === "deep_tunnel" || archType === "tunel_profundo") {
                meta = {
                    code: "ARQ-04",
                    title: "TÚNEL PROFUNDO · ESCUDO TBM + LUMBRERA",
                    vars: [
                        ["De", "Di + 2·ts"],
                        ["S2", "Cárcamo pluvial bajo solera"],
                        ["COTA", `${station?.depth_meters ?? -48} m · Lumbrera S_v`],
                    ]
                };
                body = `
                    <line x1="20" y1="22" x2="340" y2="22" stroke="#111111" stroke-width="1.2" stroke-dasharray="5 3"/>
                    <text x="24" y="16" fill="#52525b" font-size="8" font-family="monospace">GRADE ±0.00 · DEEP TBM SHIELD</text>
                    <rect x="162" y="22" width="36" height="44" fill="#f4f4f5" stroke="#111111" stroke-width="1.1"/>
                    <text x="204" y="42" fill="#52525b" font-size="7.5" font-family="monospace">SHAFT S_v</text>
                    <circle cx="180" cy="116" r="56" fill="url(#dimHatch45)" stroke="#111111" stroke-width="1.6"/>
                    <circle cx="180" cy="116" r="47" fill="#ffffff" stroke="#111111" stroke-width="1.4"/>
                    <rect x="136" y="136" width="88" height="8" fill="#f4f4f5" stroke="#111111" stroke-width="1.1"/>
                    <rect x="164" y="148" width="32" height="12" fill="#e4e4e7" stroke="#111111" stroke-width="1"/>
                    <text x="180" y="157" fill="#111111" font-size="6.8" font-family="monospace" font-weight="700" text-anchor="middle">SUMP S2</text>
                    ${trackPair(156, 204, 136)}
                    ${this._dimH(124, 236, 184, "De = Di + 2·ts")}
                    ${this._dimV(60, 172, 248, "De")}
                `;
            } else if (archType === "surface" || archType === "superficial") {
                meta = {
                    code: "ARQ-05",
                    title: "SUPERFICIAL · VÍA CONFINADA + PASARELA PEATONAL",
                    vars: [
                        ["W_row", "2·Wt + 2·W_lat + 2·S1"],
                        ["Hc", "Gálibo catenaria + pasarela PMR"],
                        ["Hb", "Capa de balasto / losa"],
                    ]
                };
                body = `
                    <rect x="66" y="34" width="228" height="14" fill="#f4f4f5" stroke="#111111" stroke-width="1.3"/>
                    <text x="180" y="44" fill="#111111" font-size="7.5" font-family="monospace" font-weight="700" text-anchor="middle">PEDESTRIAN OVERPASS · PMR LIFT</text>
                    <rect x="78" y="48" width="12" height="94" fill="#ffffff" stroke="#111111" stroke-width="1.2"/>
                    <rect x="270" y="48" width="12" height="94" fill="#ffffff" stroke="#111111" stroke-width="1.2"/>
                    <rect x="52" y="112" width="8" height="30" fill="#d4d4d8" stroke="#111111" stroke-width="1.1"/>
                    <rect x="300" y="112" width="8" height="30" fill="#d4d4d8" stroke="#111111" stroke-width="1.1"/>
                    <rect x="64" y="124" width="38" height="18" fill="#ffffff" stroke="#111111" stroke-width="1.1"/>
                    <rect x="258" y="124" width="38" height="18" fill="#ffffff" stroke="#111111" stroke-width="1.1"/>
                    <line x1="22" y1="142" x2="338" y2="142" stroke="#111111" stroke-width="1.8"/>
                    <rect x="22" y="142" width="316" height="14" fill="url(#dimHatch45)"/>
                    ${trackPair(144, 216, 134)}
                    ${this._dimH(52, 308, 174, "W_row = 2·Wt + 2·W_lat + 2·S1")}
                    ${this._dimV(48, 134, 316, "Hc")}
                `;
            } else if (archType === "elevated_viaduct" || archType === "elevado") {
                meta = {
                    code: "ARQ-06",
                    title: "VIADUCTO ELEVADO · TRABE CAJÓN + PILA SÍSMICA",
                    vars: [
                        ["W_v", "2·Wt + 2·W_lat + 2·tw"],
                        ["H_clear", "Gálibo vial ≥ +5.50 m"],
                        ["PILA", "Columna + aislador elastomérico"],
                    ]
                };
                body = `
                    <polyline points="68,36 180,20 292,36" fill="none" stroke="#111111" stroke-width="1.4"/>
                    <line x1="82" y1="34" x2="82" y2="86" stroke="#444444" stroke-width="1"/>
                    <line x1="278" y1="34" x2="278" y2="86" stroke="#444444" stroke-width="1"/>
                    <rect x="52" y="86" width="256" height="10" fill="#ffffff" stroke="#111111" stroke-width="1.4"/>
                    <rect x="58" y="74" width="36" height="12" fill="#e4e4e7" stroke="#111111" stroke-width="1"/>
                    <rect x="266" y="74" width="36" height="12" fill="#e4e4e7" stroke="#111111" stroke-width="1"/>
                    ${trackPair(142, 218, 86)}
                    <polygon points="104,96 256,96 232,124 128,124" fill="#e4e4e7" stroke="#111111" stroke-width="1.5"/>
                    <rect x="162" y="124" width="36" height="6" fill="#111111"/>
                    <rect x="166" y="130" width="28" height="36" fill="url(#dimHatch45)" stroke="#111111" stroke-width="1.4"/>
                    <line x1="24" y1="166" x2="336" y2="166" stroke="#111111" stroke-width="1.8"/>
                    ${this._dimH(52, 308, 184, "W_v = 2·Wt + 2·W_lat + 2·tw")}
                    ${this._dimV(124, 166, 214, "H_clear")}
                `;
            } else {
                // Default: Cut-and-Cover
                body = `
                    <line x1="20" y1="24" x2="340" y2="24" stroke="#111111" stroke-width="1.2" stroke-dasharray="5 3"/>
                    <text x="24" y="18" fill="#52525b" font-size="8" font-family="monospace">GRADE ±0.00 · OVERBURDEN S1</text>
                    <rect x="64" y="44" width="232" height="118" fill="url(#dimHatch45)" stroke="#111111" stroke-width="1.6"/>
                    <rect x="76" y="54" width="208" height="98" fill="#ffffff" stroke="#111111" stroke-width="1.2"/>
                    <rect x="76" y="92" width="208" height="9" fill="#e4e4e7" stroke="#111111" stroke-width="1.1"/>
                    <text x="180" y="75" fill="#111111" font-size="7.5" font-family="monospace" font-weight="700" text-anchor="middle">MEZZANINE CONCOURSE · Hm</text>
                    <rect x="176" y="101" width="8" height="51" fill="#e4e4e7" stroke="#111111" stroke-width="1.1"/>
                    <rect x="76" y="138" width="32" height="14" fill="#e4e4e7" stroke="#111111" stroke-width="1"/>
                    <rect x="252" y="138" width="32" height="14" fill="#e4e4e7" stroke="#111111" stroke-width="1"/>
                    ${trackPair(136, 224, 152)}
                    ${this._dimH(64, 296, 178, "W_box = 2·Wt + Wp + 2·tw")}
                    ${this._dimV(24, 162, 310, "H1")}
                    ${this._dimV(101, 152, 52, "Hp", "left")}
                `;
            }

            const rowsHtml = meta.vars.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join("");
            return `
                <div class="dim-drawing-sheet">
                    <div style="display:flex; justify-content:space-between; align-items:center; padding:2px 4px 6px; border-bottom:1px solid #e4e4e7; margin-bottom:4px; font-family:monospace; font-size:9.5px; color:#111111;">
                        <strong>${escapeHtml(meta.code)} · ${escapeHtml(meta.title)}</strong>
                        <span style="color:#71717a;">DIMENSIONAL-DRAWING</span>
                    </div>
                    <svg viewBox="0 0 360 196" width="100%" aria-label="${escapeHtml(meta.title)}" style="display:block; background:#ffffff;">
                        ${defs}
                        <rect width="360" height="196" fill="#ffffff"/>
                        ${body}
                    </svg>
                    <table class="dim-var-table"><tbody>${rowsHtml}</tbody></table>
                </div>
            `;
        },

        renderTechnicalStationPlanSvg(station = null) {
            const stName = station ? station.name : "ESTACIÓN CENTRAL INTERMODAL";
            const depth = station ? station.depth_meters : -13.5;
            return `
                <div class="dim-drawing-sheet">
                    <div style="display:flex; justify-content:space-between; align-items:center; padding:2px 4px 6px; border-bottom:1px solid #e4e4e7; margin-bottom:4px; font-family:monospace; font-size:9.5px; color:#111111;">
                        <strong>EST-PLN-01 · PLANTA TÉCNICA: ${escapeHtml(stName.toUpperCase())}</strong>
                        <span style="color:#52525b;">COTA ${depth} m</span>
                    </div>
                    <svg viewBox="0 0 480 240" width="100%" aria-label="Plano técnico de estación ${escapeHtml(stName)}" style="display:block; background:#ffffff;">
                        <defs>
                            <pattern id="stGrid" width="20" height="20" patternUnits="userSpaceOnUse">
                                <path d="M 20 0 L 0 0 0 20" fill="none" stroke="#f1f5f9" stroke-width="0.8"/>
                            </pattern>
                        </defs>
                        <rect width="480" height="240" fill="url(#stGrid)"/>
                        <!-- Accesos Nivel Calle -->
                        <line x1="16" y1="26" x2="464" y2="26" stroke="#64748b" stroke-width="1" stroke-dasharray="5 3"/>
                        <text x="20" y="18" fill="#475569" font-size="8" font-family="monospace" font-weight="700">NIVEL CALZADA (±0.00 m) · ACCESOS Y ASCENSORES PMR</text>
                        <rect x="86" y="14" width="64" height="16" fill="#ffffff" stroke="#111111" stroke-width="1.2"/>
                        <text x="118" y="25" fill="#111111" font-size="7.5" font-family="monospace" font-weight="700" text-anchor="middle">ACCESO A1</text>
                        <rect x="330" y="14" width="64" height="16" fill="#ffffff" stroke="#111111" stroke-width="1.2"/>
                        <text x="362" y="25" fill="#111111" font-size="7.5" font-family="monospace" font-weight="700" text-anchor="middle">ACCESO A2</text>

                        <!-- Cajón principal estación -->
                        <rect x="44" y="34" width="392" height="182" fill="#f8fafc" stroke="#111111" stroke-width="1.8"/>
                        <!-- Vestíbulo / Mezzanine -->
                        <rect x="56" y="42" width="368" height="44" fill="#ffffff" stroke="#475569" stroke-width="1.1"/>
                        <text x="64" y="54" fill="#0f172a" font-size="7.5" font-family="monospace" font-weight="700">VESTÍBULO (-4.8 m) · TVM · TORNIQUETES</text>
                        ${Array.from({ length: 8 }, (_, i) => `<rect x="${112 + i * 22}" y="62" width="5" height="14" fill="#111111"/>`).join("")}
                        <rect x="304" y="58" width="28" height="22" rx="2" fill="#dbeafe" stroke="#0055a4" stroke-width="1.3"/>
                        <text x="318" y="72" fill="#0055a4" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">PMR</text>
                        <rect x="360" y="58" width="54" height="22" fill="#e2e8f0" stroke="#111111" stroke-width="1"/>
                        <text x="387" y="72" fill="#111111" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">PCCO</text>

                        <!-- Escaleras fijas y mecánicas -->
                        ${[98, 174, 276, 350].map((ex, i) => `
                            <rect x="${ex}" y="90" width="32" height="20" fill="#f1f5f9" stroke="#111111" stroke-width="1"/>
                            <line x1="${ex + 2}" y1="95" x2="${ex + 30}" y2="95" stroke="#64748b" stroke-width="0.7"/>
                            <line x1="${ex + 2}" y1="100" x2="${ex + 30}" y2="100" stroke="#64748b" stroke-width="0.7"/>
                            <line x1="${ex + 2}" y1="105" x2="${ex + 30}" y2="105" stroke="#64748b" stroke-width="0.7"/>
                            <text x="${ex + 16}" y="103" fill="#111111" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">${i % 2 === 0 ? "EM" : "E"}${i + 1}</text>
                        `).join("")}

                        <!-- Vía 1 -->
                        <rect x="54" y="114" width="372" height="20" fill="#e2e8f0" stroke="#475569" stroke-width="0.9"/>
                        <line x1="54" y1="120" x2="426" y2="120" stroke="#111111" stroke-width="1.3"/>
                        <line x1="54" y1="128" x2="426" y2="128" stroke="#111111" stroke-width="1.3"/>
                        <text x="64" y="126" fill="#0055a4" font-size="7.5" font-family="monospace" font-weight="700">VÍA 1 · SENTIDO A ◀</text>

                        <!-- Andén Central Isla con PSD y Ascensor -->
                        <rect x="54" y="136" width="372" height="36" fill="#ffffff" stroke="#111111" stroke-width="1.5"/>
                        <line x1="60" y1="139" x2="420" y2="139" stroke="#0055a4" stroke-width="2" stroke-dasharray="10 4"/>
                        <line x1="60" y1="169" x2="420" y2="169" stroke="#0055a4" stroke-width="2" stroke-dasharray="10 4"/>
                        <text x="180" y="157" fill="#0f172a" font-size="8" font-family="monospace" font-weight="700" text-anchor="middle">ANDÉN CENTRAL ISLA (PSD / PODOTÁCTIL)</text>
                        <rect x="304" y="143" width="28" height="22" rx="2" fill="#dbeafe" stroke="#0055a4" stroke-width="1.3"/>
                        <text x="318" y="157" fill="#0055a4" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">ASC</text>

                        <!-- Vía 2 -->
                        <rect x="54" y="174" width="372" height="20" fill="#e2e8f0" stroke="#475569" stroke-width="0.9"/>
                        <line x1="54" y1="180" x2="426" y2="180" stroke="#111111" stroke-width="1.3"/>
                        <line x1="54" y1="188" x2="426" y2="188" stroke="#111111" stroke-width="1.3"/>
                        <text x="416" y="186" fill="#0055a4" font-size="7.5" font-family="monospace" font-weight="700" text-anchor="end">▶ VÍA 2 · SENTIDO B</text>

                        <!-- Conexiones y Emergencia -->
                        <rect x="56" y="197" width="120" height="15" rx="2" fill="#fee2e2" stroke="#dc2626" stroke-width="1"/>
                        <text x="116" y="207" fill="#991b1b" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">SALIDA EMERGENCIA SE-1</text>
                        <rect x="276" y="197" width="148" height="15" rx="2" fill="#fef3c7" stroke="#d97706" stroke-width="1"/>
                        <text x="350" y="207" fill="#92400e" font-size="7" font-family="monospace" font-weight="700" text-anchor="middle">PASILLO CORRESPONDENCIA ⇄</text>
                        ${this._dimH(44, 436, 229, "L_EST = 160.0 m · ANDÉN 140.0 m")}
                    </svg>
                </div>
            `;
        },

        renderRedesignedTrainsComparisonSvg() {
            return `
                <div class="dim-drawing-sheet">
                    <div class="dim-sheet-header">
                        <strong>MAT-ROD-01 / 02 · COMPARATIVA DE MATERIAL RODANTE REDISEÑADO</strong>
                        <span class="dim-sheet-meta">M-900 vs AL-450</span>
                    </div>
                    <svg viewBox="0 0 680 215" width="100%" aria-label="Trenes rediseñados lado a lado" style="display:block; background:var(--dim-bg, #ffffff);">
                        <!-- VARIANTE A: METRO PESADO M-900 -->
                        <text x="16" y="16" fill="var(--dim-ink, #0f172a)" font-size="9.5" font-weight="700">VARIANTE A · SERIE M-900 (CAJA METÁLICA + BANDA CONTINUA)</text>
                        <rect x="18" y="36" width="234" height="54" rx="5" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <line x1="19" y1="74" x2="251" y2="74" stroke="var(--accent-primary, #0055a4)" stroke-width="2.4"/>
                        <!-- Banda horizontal continua de ventanas -->
                        <rect x="20" y="48" width="230" height="20" rx="2" fill="var(--dim-glass-fill, #1e293b)"/>
                        ${[50, 108, 166, 214].map(dx => `
                            <rect x="${dx}" y="46" width="22" height="42" fill="none" stroke="var(--dim-muted, #334155)" stroke-width="1"/>
                            <line x1="${dx + 11}" y1="46" x2="${dx + 11}" y2="88" stroke="var(--dim-ink, #0f172a)" stroke-width="0.8"/>
                        `).join("")}
                        <circle cx="58" cy="96" r="6" fill="var(--dim-wheel-fill, #94a3b8)" stroke="var(--dim-ink, #111111)" stroke-width="1.1"/>
                        <circle cx="76" cy="96" r="6" fill="var(--dim-wheel-fill, #94a3b8)" stroke="var(--dim-ink, #111111)" stroke-width="1.1"/>
                        <circle cx="194" cy="96" r="6" fill="var(--dim-wheel-fill, #94a3b8)" stroke="var(--dim-ink, #111111)" stroke-width="1.1"/>
                        <circle cx="212" cy="96" r="6" fill="var(--dim-wheel-fill, #94a3b8)" stroke="var(--dim-ink, #111111)" stroke-width="1.1"/>
                        <line x1="12" y1="103" x2="322" y2="103" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <!-- Perfil frontal M-900 -->
                        <rect x="266" y="36" width="48" height="54" rx="6" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <rect x="270" y="48" width="40" height="20" rx="2" fill="var(--dim-glass-fill, #1e293b)"/>
                        <line x1="268" y1="74" x2="312" y2="74" stroke="var(--accent-primary, #0055a4)" stroke-width="2.4"/>
                        ${this._dimH(18, 252, 119, "L1 = 21 600 mm · Vmax 90 km/h")}

                        <line x1="340" y1="10" x2="340" y2="200" stroke="var(--dim-border, #cbd5e1)" stroke-width="1" stroke-dasharray="4 3"/>

                        <!-- VARIANTE B: ALTA VELOCIDAD / METRO LIGERO AL-450 -->
                        <text x="356" y="16" fill="var(--dim-ink, #0f172a)" font-size="9.5" font-weight="700">VARIANTE B · SERIE AL-450 (PERFIL AERODINÁMICO)</text>
                        <polyline points="486,38 498,27 482,22" fill="none" stroke="var(--dim-ink, #111111)" stroke-width="1.2"/>
                        <line x1="474" y1="22" x2="492" y2="22" stroke="var(--dim-ink, #111111)" stroke-width="1.6"/>
                        <polygon points="354,84 360,72 384,48 412,38 594,38 594,88 358,88" fill="var(--dim-body-fill, #f1f5f9)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <polygon points="368,66 388,48 416,48 416,68" fill="var(--dim-glass-fill, #0f172a)"/>
                        <rect x="418" y="48" width="172" height="18" rx="2" fill="var(--dim-glass-fill, #1e293b)"/>
                        <polyline points="358,76 394,72 592,72" fill="none" stroke="#e11d48" stroke-width="2.4"/>
                        <rect x="484" y="39" width="8" height="48" fill="var(--dim-muted, #475569)" stroke="var(--dim-ink, #111111)" stroke-width="0.9"/>
                        <circle cx="404" cy="95" r="5.5" fill="var(--dim-wheel-fill, #94a3b8)" stroke="var(--dim-ink, #111111)" stroke-width="1.1"/>
                        <circle cx="488" cy="95" r="5.5" fill="var(--dim-wheel-fill, #94a3b8)" stroke="var(--dim-ink, #111111)" stroke-width="1.1"/>
                        <circle cx="564" cy="95" r="5.5" fill="var(--dim-wheel-fill, #94a3b8)" stroke="var(--dim-ink, #111111)" stroke-width="1.1"/>
                        <line x1="350" y1="103" x2="668" y2="103" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <!-- Perfil frontal AL-450 -->
                        <polygon points="614,88 608,64 618,42 628,38 644,38 654,42 664,64 658,88" fill="var(--dim-body-fill, #f1f5f9)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <polygon points="618,48 654,48 658,64 636,68 614,64" fill="var(--dim-glass-fill, #0f172a)"/>
                        ${this._dimH(354, 594, 119, "L2 = 24 800 mm · θn 24° · Vmax 130 km/h")}

                        <!-- Tabla comparativa inferior -->
                        <rect x="16" y="136" width="308" height="68" rx="4" fill="var(--dim-panel, #f8fafc)" stroke="var(--dim-border, #cbd5e1)"/>
                        <text class="svg-mono" x="26" y="152" fill="var(--dim-ink, #111111)" font-size="8.2" font-weight="700">M-900 · METRO PESADO METÁLICO</text>
                        <text x="26" y="168" fill="var(--dim-muted, #475569)" font-size="8">• Caja metálica cepillada + banda continua rasante</text>
                        <text x="26" y="182" fill="var(--dim-muted, #475569)" font-size="8">• 4 puertas (Dw = 1400 mm) · CBTC GoA4 · 1480 pax</text>
                        <text x="26" y="196" fill="var(--dim-muted, #475569)" font-size="8">• Alimentación 1500 V CC · Piso alto Hf = 1120 mm</text>

                        <rect x="356" y="136" width="308" height="68" rx="4" fill="var(--dim-panel, #f8fafc)" stroke="var(--dim-border, #cbd5e1)"/>
                        <text class="svg-mono" x="366" y="152" fill="var(--dim-ink, #111111)" font-size="8.2" font-weight="700">AL-450 · ALTA VELOCIDAD / METRO LIGERO</text>
                        <text x="366" y="168" fill="var(--dim-muted, #475569)" font-size="8">• Morro parabólico Cx = 0.28 + carenado de bogies</text>
                        <text x="366" y="182" fill="var(--dim-muted, #475569)" font-size="8">• Articulación Jacobs + pantógrafo monobrazo</text>
                        <text x="366" y="196" fill="var(--dim-muted, #475569)" font-size="8">• Bitensión 25 kV / 1500 V · Expreso Aeropuerto</text>
                    </svg>
                </div>
            `;
        },

        renderBrtPrototypesComparisonSvg(accentColor = "#10B981") {
            const brtColor = escapeHtml(accentColor || "#10B981");
            return `
                <div class="dim-drawing-sheet">
                    <div class="dim-sheet-header">
                        <strong>MAT-BRT-01 / 02 · PROTOTIPOS DE SISTEMA BRT (AUTOBUSES ARTICULADOS ELÉCTRICOS)</strong>
                        <span class="dim-sheet-meta">BRT-18E vs BRT-27E</span>
                    </div>
                    <svg viewBox="0 0 680 228" width="100%" aria-label="Prototipos de autobuses articulados y biarticulados BRT" style="display:block; background:var(--dim-bg, #ffffff);">
                        <!-- PROTOTIPO A: BRT-18E ARTICULADO ELÉCTRICO (RAMALES) -->
                        <text x="16" y="16" fill="var(--dim-ink, #0f172a)" font-size="9.5" font-weight="700">PROTOTIPO A · BRT-18E ARTICULADO ELÉCTRICO (18.5 m · RAMALES)</text>
                        <!-- Carenado superior de baterías LFP + HVAC + pantógrafo rápido -->
                        <rect x="44" y="29" width="76" height="7" rx="2.5" fill="var(--dim-muted, #64748b)" opacity="0.65"/>
                        <rect x="150" y="29" width="66" height="7" rx="2.5" fill="var(--dim-muted, #64748b)" opacity="0.65"/>
                        <polyline points="200,29 208,21 196,17" fill="none" stroke="var(--dim-ink, #111111)" stroke-width="1.2"/>
                        <line x1="190" y1="17" x2="205" y2="17" stroke="var(--dim-ink, #111111)" stroke-width="1.6"/>
                        <!-- Módulo delantero + fuelle central + módulo trasero -->
                        <path d="M 18 82 L 24 44 Q 27 36 37 36 L 138 36 L 138 86 L 20 86 Z" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <rect x="138" y="38" width="12" height="47" fill="#334155" stroke="var(--dim-ink, #111111)" stroke-width="1"/>
                        ${[44, 52, 60, 68, 76].map(y => `<line x1="139" y1="${y}" x2="149" y2="${y}" stroke="#94a3b8" stroke-width="0.7"/>`).join("")}
                        <rect x="150" y="36" width="98" height="50" rx="3.5" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <!-- Banda acristalada rasante + letrero LED + franja de librea BRT -->
                        <polygon points="22,68 27,43 44,43 44,68" fill="var(--dim-glass-fill, #0f172a)"/>
                        <rect x="46" y="45" width="90" height="21" rx="1.5" fill="var(--dim-glass-fill, #1e293b)"/>
                        <rect x="152" y="45" width="92" height="21" rx="1.5" fill="var(--dim-glass-fill, #1e293b)"/>
                        <rect x="27" y="38" width="16" height="4" rx="1" fill="#FACC15"/>
                        <line x1="20" y1="73" x2="246" y2="73" stroke="${brtColor}" stroke-width="2.8"/>
                        <!-- 3 Puertas dobles piso bajo -->
                        ${[58, 102, 184].map(dx => `
                            <rect x="${dx}" y="46" width="20" height="39" fill="none" stroke="var(--dim-muted, #475569)" stroke-width="1"/>
                            <line x1="${dx + 10}" y1="46" x2="${dx + 10}" y2="85" stroke="var(--dim-ink, #111111)" stroke-width="0.8"/>
                        `).join("")}
                        <!-- Ejes y llantas (3 ejes) -->
                        ${[50, 120, 214].map(cx => `
                            <circle cx="${cx}" cy="88" r="7.2" fill="var(--dim-wheel-fill, #475569)" stroke="var(--dim-ink, #111111)" stroke-width="1.2"/>
                            <circle cx="${cx}" cy="88" r="3.1" fill="var(--dim-bg, #ffffff)"/>
                        `).join("")}
                        <line x1="12" y1="97" x2="322" y2="97" stroke="var(--dim-ink, #111111)" stroke-width="1.3"/>
                        <!-- Vista frontal BRT-18E -->
                        <rect x="266" y="36" width="46" height="54" rx="7" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <rect x="272" y="40" width="34" height="5" rx="1.2" fill="#0F172A"/>
                        <text class="svg-mono" x="289" y="44" fill="#FACC15" font-size="4.4" font-weight="700" text-anchor="middle">S1 · RAMAL</text>
                        <rect x="271" y="47" width="36" height="22" rx="2.5" fill="var(--dim-glass-fill, #0f172a)"/>
                        <line x1="268" y1="74" x2="310" y2="74" stroke="${brtColor}" stroke-width="2.8"/>
                        <circle cx="275" cy="82" r="2.1" fill="#FEF9C3" stroke="var(--dim-ink, #111111)" stroke-width="0.6"/>
                        <circle cx="303" cy="82" r="2.1" fill="#FEF9C3" stroke="var(--dim-ink, #111111)" stroke-width="0.6"/>
                        ${this._dimH(18, 248, 114, "L1 = 18 500 mm · Rmin 12 m · 165 pax")}

                        <line x1="338" y1="10" x2="338" y2="212" stroke="var(--dim-border, #cbd5e1)" stroke-width="1" stroke-dasharray="4 3"/>

                        <!-- PROTOTIPO B: BRT-27E BIARTICULADO TRONCAL (3 MÓDULOS + 2 FUELLES) -->
                        <text x="352" y="16" fill="var(--dim-ink, #0f172a)" font-size="9.5" font-weight="700">PROTOTIPO B · BRT-27E BIARTICULADO TRONCAL (27.0 m)</text>
                        <rect x="372" y="29" width="54" height="6.5" rx="2.2" fill="var(--dim-muted, #64748b)" opacity="0.65"/>
                        <rect x="448" y="29" width="52" height="6.5" rx="2.2" fill="var(--dim-muted, #64748b)" opacity="0.65"/>
                        <rect x="522" y="29" width="60" height="6.5" rx="2.2" fill="var(--dim-muted, #64748b)" opacity="0.65"/>
                        <!-- Módulo 1 (Cabina aerodinámica tram-bus Cx 0.34) -->
                        <path d="M 350 82 L 357 42 Q 361 36 371 36 L 434 36 L 434 86 L 352 86 Z" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <!-- Fuelle 1 -->
                        <rect x="434" y="38" width="10" height="47" fill="#334155" stroke="var(--dim-ink, #111111)" stroke-width="1"/>
                        <!-- Módulo 2 central -->
                        <rect x="444" y="36" width="64" height="50" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <!-- Fuelle 2 -->
                        <rect x="508" y="38" width="10" height="47" fill="#334155" stroke="var(--dim-ink, #111111)" stroke-width="1"/>
                        <!-- Módulo 3 trasero -->
                        <rect x="518" y="36" width="76" height="50" rx="3" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <!-- Acristalamiento continuo y franja de corredor troncal -->
                        <polygon points="354,67 360,43 374,43 374,67" fill="var(--dim-glass-fill, #0f172a)"/>
                        <rect x="376" y="45" width="56" height="20" rx="1.5" fill="var(--dim-glass-fill, #1e293b)"/>
                        <rect x="446" y="45" width="60" height="20" rx="1.5" fill="var(--dim-glass-fill, #1e293b)"/>
                        <rect x="520" y="45" width="70" height="20" rx="1.5" fill="var(--dim-glass-fill, #1e293b)"/>
                        <line x1="352" y1="73" x2="592" y2="73" stroke="${brtColor}" stroke-width="2.8"/>
                        <!-- 5 Puertas rápidas nivel andén 920mm / piso bajo -->
                        ${[392, 456, 484, 534, 566].map(dx => `
                            <rect x="${dx}" y="46" width="14" height="39" fill="none" stroke="var(--dim-muted, #475569)" stroke-width="0.9"/>
                            <line x1="${dx + 7}" y1="46" x2="${dx + 7}" y2="85" stroke="var(--dim-ink, #111111)" stroke-width="0.7"/>
                        `).join("")}
                        <!-- 4 Ejes con cubiertas aerodinámicas -->
                        ${[376, 420, 488, 562].map(cx => `
                            <circle cx="${cx}" cy="88" r="6.8" fill="var(--dim-wheel-fill, #475569)" stroke="var(--dim-ink, #111111)" stroke-width="1.2"/>
                            <circle cx="${cx}" cy="88" r="2.8" fill="var(--dim-bg, #ffffff)"/>
                        `).join("")}
                        <line x1="346" y1="97" x2="668" y2="97" stroke="var(--dim-ink, #111111)" stroke-width="1.3"/>
                        <!-- Vista frontal BRT-27E Tram-Bus -->
                        <path d="M 616 89 L 610 56 Q 613 38 625 36 L 649 36 Q 661 38 664 56 L 658 89 Z" fill="var(--dim-body-fill, #e2e8f0)" stroke="var(--dim-ink, #111111)" stroke-width="1.4"/>
                        <rect x="620" y="40" width="34" height="4.8" rx="1.2" fill="#0F172A"/>
                        <text class="svg-mono" x="637" y="44" fill="#FACC15" font-size="4.4" font-weight="700" text-anchor="middle">BRT · 27E</text>
                        <polygon points="617,47 657,47 660,67 614,67" fill="var(--dim-glass-fill, #0f172a)"/>
                        <line x1="614" y1="74" x2="660" y2="74" stroke="${brtColor}" stroke-width="2.8"/>
                        <line x1="617" y1="81" x2="626" y2="81" stroke="#FEF9C3" stroke-width="2.4" stroke-linecap="round"/>
                        <line x1="648" y1="81" x2="657" y2="81" stroke="#FEF9C3" stroke-width="2.4" stroke-linecap="round"/>
                        ${this._dimH(350, 594, 114, "L2 = 27 000 mm · 260 pax · 0 Emisiones")}

                        <!-- Cuadros técnicos inferiores -->
                        <rect x="16" y="132" width="308" height="84" rx="5" fill="var(--dim-panel, #f8fafc)" stroke="var(--dim-border, #cbd5e1)"/>
                        <text class="svg-mono" x="26" y="148" fill="var(--dim-ink, #111111)" font-size="8.2" font-weight="700">BRT-18E · ARTICULADO DE RAMALES Y ALIMENTACIÓN</text>
                        <text x="26" y="164" fill="var(--dim-muted, #475569)" font-size="8">• Eje trasero direccional · Radio de giro mínimo R = 12.0 m</text>
                        <text x="26" y="178" fill="var(--dim-muted, #475569)" font-size="8">• Ideal para ramales Norte/Oriente/Sur desde Terminal Ramal</text>
                        <text x="26" y="192" fill="var(--dim-muted, #475569)" font-size="8">• Baterías LFP 420 kWh + carga pantógrafo 450 kW (6 min)</text>
                        <text x="26" y="206" fill="var(--dim-muted, #475569)" font-size="8">• Frenado regenerativo ADAS adaptado a lluvia EdoMex</text>

                        <rect x="352" y="132" width="312" height="84" rx="5" fill="var(--dim-panel, #f8fafc)" stroke="var(--dim-border, #cbd5e1)"/>
                        <text class="svg-mono" x="362" y="148" fill="var(--dim-ink, #111111)" font-size="8.2" font-weight="700">BRT-27E · BIARTICULADO TRONCAL DE ALTA CAPACIDAD</text>
                        <text x="362" y="164" fill="var(--dim-muted, #475569)" font-size="8">• Diseño tipo Tranvía sobre llantas · 2 fuelles herméticos</text>
                        <text x="362" y="178" fill="var(--dim-muted, #475569)" font-size="8">• Doble puerta por costado + nivelación neumática ±40 mm</text>
                        <text x="362" y="192" fill="var(--dim-muted, #475569)" font-size="8">• Control electrónico ESP/ABS articulado + clima en vivo</text>
                        <text x="362" y="206" fill="var(--dim-muted, #475569)" font-size="8">• Autonomía 320 km · Telemetría V2X con semáforos PCCO</text>
                    </svg>
                </div>
            `;
        }
    };

    // =========================================================================
    // 5B. PLANIFICADOR DE TRAYECTOS (JOURNEY PLANNER) Y LÁMINA TÉCNICA MAESTRA
    // =========================================================================
    const JourneyPlannerEngine = {
        init() {
            const originSel = document.getElementById("plannerOriginSelect");
            const destSel = document.getElementById("plannerDestSelect");
            if (!originSel || !destSel) return;

            const sorted = NetworkStore.getSortedStations();
            const optsHtml = sorted.map(s => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml((s.lines || []).join("/") || "Indep.")})</option>`).join("");
            originSel.innerHTML = optsHtml;
            destSel.innerHTML = optsHtml;

            if (sorted.length >= 2) {
                const stA = sorted.find(s => /Santa Mónica/i.test(s.name)) || sorted[0];
                const stB = sorted.find(s => /Ciudad Azteca|Tlacotepec/i.test(s.name) && s.id !== stA.id) || sorted[Math.min(18, sorted.length - 1)];
                originSel.value = String(stA.id);
                destSel.value = String(stB.id);
                this.renderPlan(stA.id, stB.id, "plannerResultContainer");
            }

            document.getElementById("btnPlannerSwap")?.addEventListener("click", () => {
                const tmp = originSel.value;
                originSel.value = destSel.value;
                destSel.value = tmp;
                this.renderPlan(Number(originSel.value), Number(destSel.value), "plannerResultContainer");
            });

            document.getElementById("btnPlannerCalculate")?.addEventListener("click", () => {
                this.renderPlan(Number(originSel.value), Number(destSel.value), "plannerResultContainer");
            });
        },

        findShortestRoute(originId, destId) {
            if (!originId || !destId || originId === destId) return null;
            const adj = new Map();
            const addEdge = (u, v, lineCode, isCorridor = false) => {
                if (!adj.has(u)) adj.set(u, []);
                adj.get(u).push({ to: v, lineCode, isCorridor });
            };

            for (const ln of NetworkStore.lines) {
                if (ln.operational_status === "suspended" || ln.status === "suspended") continue;
                const stops = ln.stops || [];
                for (let i = 0; i < stops.length - 1; i++) {
                    const a = stops[i];
                    const b = stops[i + 1];
                    if (
                        a.segment_status === "closed_permanent" || b.segment_status === "closed_permanent" ||
                        a.segment_status === "construction" || b.segment_status === "construction"
                    ) continue;
                    addEdge(a.station_id, b.station_id, ln.code, false);
                    addEdge(b.station_id, a.station_id, ln.code, false);
                }
            }
            for (const c of (NetworkStore.transferCorridors || [])) {
                if (c.status === "construction" || c.operational_status === "construction") continue;
                addEdge(c.from_station_id, c.to_station_id, "CORR", true);
                addEdge(c.to_station_id, c.from_station_id, "CORR", true);
            }

            // BFS sobre (estación, línea) o BFS con coste de transbordo reducido (0-1 / Dijkstra ligero)
            const dist = new Map();
            const prev = new Map();
            const queue = [{ id: originId, line: null, cost: 0 }];
            dist.set(`${originId}|null`, 0);

            let bestEndKey = null;
            let bestCost = Infinity;

            while (queue.length > 0) {
                queue.sort((a, b) => a.cost - b.cost);
                const cur = queue.shift();
                const curKey = `${cur.id}|${cur.line}`;
                if (cur.cost > (dist.get(curKey) ?? Infinity)) continue;
                if (cur.id === destId && cur.cost < bestCost) {
                    bestCost = cur.cost;
                    bestEndKey = curKey;
                    break;
                }

                const neighbors = adj.get(cur.id) || [];
                for (const nb of neighbors) {
                    const transferPenalty = cur.line && cur.line !== nb.lineCode ? 4 : 0;
                    const stepCost = (nb.isCorridor ? 3 : 1) + transferPenalty;
                    const nxtCost = cur.cost + stepCost;
                    const nxtKey = `${nb.to}|${nb.lineCode}`;
                    if (nxtCost < (dist.get(nxtKey) ?? Infinity)) {
                        dist.set(nxtKey, nxtCost);
                        prev.set(nxtKey, { prevKey: curKey, fromId: cur.id, toId: nb.to, lineCode: nb.lineCode, isCorridor: nb.isCorridor });
                        queue.push({ id: nb.to, line: nb.lineCode, cost: nxtCost });
                    }
                }
            }

            if (!bestEndKey) return null;
            const edges = [];
            let trace = bestEndKey;
            while (prev.has(trace)) {
                const step = prev.get(trace);
                edges.push(step);
                trace = step.prevKey;
            }
            edges.reverse();

            // Agrupar tramos continuos por línea
            const segments = [];
            for (const e of edges) {
                const last = segments[segments.length - 1];
                if (last && last.lineCode === e.lineCode) {
                    last.toId = e.toId;
                    last.stopsCount += 1;
                } else {
                    segments.push({
                        lineCode: e.lineCode,
                        isCorridor: e.isCorridor,
                        fromId: e.fromId,
                        toId: e.toId,
                        stopsCount: 1,
                    });
                }
            }
            return {
                segments,
                totalStops: edges.filter(e => !e.isCorridor).length,
                transfers: Math.max(0, segments.filter(s => !s.isCorridor).length - 1),
                etaMinutes: Math.max(2, Math.round(edges.length * 1.9 + Math.max(0, segments.length - 1) * 3)),
            };
        },

        renderPlan(originId, destId, containerId) {
            const box = document.getElementById(containerId);
            if (!box) return;
            if (!originId || !destId || originId === destId) {
                box.innerHTML = `<p class="form-hint">Selecciona dos estaciones distintas para calcular el itinerario.</p>`;
                return;
            }
            const route = this.findShortestRoute(originId, destId);
            if (!route) {
                box.innerHTML = `<div class="itinerary-summary" style="color:var(--status-crit);">No se encontró ruta comercial abierta entre las estaciones seleccionadas.</div>`;
                return;
            }

            const stepsHtml = route.segments.map(seg => {
                const fromSt = NetworkStore.stationsById.get(seg.fromId);
                const toSt = NetworkStore.stationsById.get(seg.toId);
                if (seg.isCorridor) {
                    return `
                        <div class="itinerary-step" style="border-left-color:#d97706;">
                            <span style="font-size:13px;">🚶</span>
                            <div>
                                <strong>Pasillo de Correspondencia</strong>
                                <div style="color:var(--text-secondary); font-size:11px;">${escapeHtml(fromSt?.name || "")} ⇄ ${escapeHtml(toSt?.name || "")} · ~3 min a pie</div>
                            </div>
                        </div>
                    `;
                }
                const ln = NetworkStore.linesByCode.get(seg.lineCode);
                const col = ln?.color || "#0055A4";
                const txt = ln?.text_color || "#FFFFFF";
                return `
                    <div class="itinerary-step" style="border-left-color:${col};">
                        <span class="line-badge-sm" style="background:${col}; color:${txt};">${escapeHtml(seg.lineCode)}</span>
                        <div>
                            <strong>${escapeHtml(fromSt?.name || "")} → ${escapeHtml(toSt?.name || "")}</strong>
                            <div style="color:var(--text-secondary); font-size:11px;">${escapeHtml(ln?.name || ("Línea " + seg.lineCode))} · ${seg.stopsCount} tramo(s) · Frec. ${ln?.frequency_seconds || 180} s</div>
                        </div>
                    </div>
                `;
            }).join("");

            box.innerHTML = `
                <div class="itinerary-summary">
                    <span>⏱ ${route.etaMinutes} min estimados</span>
                    <span>${route.totalStops} tramos · ${route.transfers} transbordo(s)</span>
                </div>
                ${stepsHtml}
            `;
        }
    };

    const TechBoardController = {
        activeArch: "cut_and_cover",

        render() {
            const grid = document.getElementById("techboardGrid");
            if (!grid) return;

            const sampleStation = NetworkStore.stationsById.get(NetworkStore.selectedStationId)
                || NetworkStore.stations.find(s => /Santa Mónica/i.test(s.name))
                || NetworkStore.stations[0]
                || null;

            const activeLinesPreview = NetworkStore.lines.slice(0, 8).map(ln => {
                const stColor = ln.operational_status === "operational" ? "#16a34a" : (ln.operational_status === "partial" ? "#d97706" : "#0284c7");
                const stLabel = ln.operational_status === "operational" ? `Normal · ${ln.frequency_seconds} s` : (ln.operational_status === "partial" ? "Parcial / Reg." : "En Obra");
                return `
                    <div style="display:flex; align-items:center; justify-content:space-between; padding:5px 8px; border:1px solid var(--border-hairline); border-radius:4px; background:var(--bg-elevated); font-size:11px;">
                        <div style="display:flex; align-items:center; gap:6px; min-width:0;">
                            <span class="line-badge-sm" style="background:${ln.color}; color:${ln.text_color};">${escapeHtml(ln.code)}</span>
                            <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-weight:600;">${escapeHtml(ln.name)}</span>
                        </div>
                        <span class="tabular" style="color:${stColor}; font-weight:700; font-size:10px; flex-shrink:0;">● ${stLabel}</span>
                    </div>
                `;
            }).join("");

            const archButtons = [
                ["cut_and_cover", "01 · Cajón Cut-and-Cover"],
                ["natm_austrian", "02 · Método Austriaco (NATM)"],
                ["barcelona_solution", "03 · Solución Barcelona"],
                ["deep_tunnel", "04 · Túnel Profundo TBM"],
                ["surface", "05 · Superficial"],
                ["elevated_viaduct", "06 · Viaducto Elevado"],
            ].map(([k, lbl]) => `
                <button type="button" class="dim-arch-btn ${this.activeArch === k ? "active" : ""}" data-tb-arch="${k}">${lbl}</button>
            `).join("");

            grid.innerHTML = `
                <article class="tb-panel">
                    <div class="tb-panel-head">
                        <span class="tb-panel-code">PANEL 01</span>
                        <h3 class="tb-panel-title">Material Rodante · Dos Variantes Lado a Lado</h3>
                        <span class="tabular" style="font-size:10px; color:var(--text-muted);">M-900 / AL-450</span>
                    </div>
                    <div class="tb-panel-body">
                        ${BlueprintRenderer.renderRedesignedTrainsComparisonSvg()}
                    </div>
                </article>

                <article class="tb-panel tb-full">
                    <div class="tb-panel-head">
                        <span class="tb-panel-code">PANEL 01B</span>
                        <h3 class="tb-panel-title">Prototipos BRT · Autobuses Articulados y Biarticulados Eléctricos</h3>
                        <span class="tabular" style="font-size:10px; color:var(--text-muted);">BRT-18E / BRT-27E</span>
                    </div>
                    <div class="tb-panel-body">
                        ${BlueprintRenderer.renderBrtPrototypesComparisonSvg("#10B981")}
                    </div>
                </article>

                <article class="tb-panel">
                    <div class="tb-panel-head">
                        <span class="tb-panel-code">PANEL 02 &amp; 03</span>
                        <h3 class="tb-panel-title">Red Esquemática 45°/90° &amp; Estado Operativo en Línea</h3>
                        <button type="button" class="btn-secondary btn-xs" id="btnTbOpenSchematic">Abrir Mapa Interactivo</button>
                    </div>
                    <div class="tb-panel-body" style="display:grid; grid-template-columns: 1.15fr 1fr; gap:10px; align-items:start;">
                        <div>
                            <a href="cartografia/lamina_rediseno_metro.svg" target="_blank" rel="noopener" title="Abrir lámina vectorial completa">
                                <img src="cartografia/lamina_rediseno_metro.png" alt="Lámina técnica maestra SIMMA" style="width:100%; border:1px solid #cbd5e1; border-radius:4px; display:block;">
                            </a>
                            <div style="margin-top:6px; display:flex; justify-content:space-between; font-size:10.5px; color:var(--text-secondary);">
                                <span>Mapa estilo London Tube (45°/90°) · Clic para ampliar</span>
                                <button type="button" class="text-link-btn" id="btnTbJumpPlanner">Ir al Planificador →</button>
                            </div>
                        </div>
                        <div style="display:flex; flex-direction:column; gap:5px;">
                            <div style="font-family:var(--font-mono); font-size:10px; font-weight:700; color:var(--text-muted);">ESTADO DE LÍNEAS EN VIVO (${NetworkStore.lines.length} LÍNEAS)</div>
                            ${activeLinesPreview}
                        </div>
                    </div>
                </article>

                <article class="tb-panel">
                    <div class="tb-panel-head">
                        <span class="tb-panel-code">PANEL 04</span>
                        <h3 class="tb-panel-title">Plano Técnico de Estación Intermodal</h3>
                        <span class="tabular" style="font-size:10px; color:var(--text-muted);">${escapeHtml(sampleStation?.name || "Central")}</span>
                    </div>
                    <div class="tb-panel-body">
                        ${BlueprintRenderer.renderTechnicalStationPlanSvg(sampleStation)}
                    </div>
                </article>

                <article class="tb-panel">
                    <div class="tb-panel-head">
                        <span class="tb-panel-code">PANEL 05</span>
                        <h3 class="tb-panel-title">Arquitectura de Línea · Estilo <code>dimensional-drawing</code></h3>
                        <span class="tabular" style="font-size:10px; color:var(--text-muted);">6 TIPOLOGÍAS</span>
                    </div>
                    <div class="tb-panel-body">
                        <div class="dim-arch-tabs">${archButtons}</div>
                        <div id="tbDimArchCanvas">
                            ${BlueprintRenderer.renderDimensionalLineArchitectureSvg(this.activeArch, sampleStation)}
                        </div>
                    </div>
                </article>
            `;

            document.getElementById("btnTbOpenSchematic")?.addEventListener("click", () => {
                document.getElementById("btnViewSchematic")?.click();
            });
            document.getElementById("btnTbJumpPlanner")?.addEventListener("click", () => {
                ControlCenterUI.switchRightTab("planner");
            });
            grid.querySelectorAll("[data-tb-arch]").forEach(btn => {
                btn.addEventListener("click", () => {
                    this.activeArch = btn.dataset.tbArch;
                    grid.querySelectorAll("[data-tb-arch]").forEach(b => b.classList.toggle("active", b === btn));
                    const host = document.getElementById("tbDimArchCanvas");
                    if (host) host.innerHTML = BlueprintRenderer.renderDimensionalLineArchitectureSvg(this.activeArch, sampleStation);
                });
            });
        }
    };

    // =========================================================================
    // 6. INTERFAZ DEL CENTRO DE CONTROL OPERATIVO (PCCO), INSPECTOR Y EDITOR
    // =========================================================================
    const LEFT_SIDEBAR_STORAGE_KEY = "simma_left_sidebar_collapsed_v1";

    const ControlCenterUI = {
        init() {
            this.renderLegendTags();
            this.renderLinesDirectory();
            this.renderAlertsPanel();
            this.renderMetricsTab();
            this.populateEditorSelects();
            this.initLeftSidebarToggle();
            this.initInfraSegmentsEditor();
            this.bindUIEvents();
            this.seedInitialTicker();
            JourneyPlannerEngine.init();
            ContextMenuManager.init();
        },

        setLeftSidebarCollapsed(collapsed, { persist = true } = {}) {
            const workspace = document.getElementById("mainWorkspace") || document.querySelector(".workspace");
            const sidebar = document.getElementById("sidebarLeft");
            const topBtn = document.getElementById("btnToggleLeftSidebar");
            const floatBtn = document.getElementById("btnFloatToggleLeftSidebar");
            const isCollapsed = Boolean(collapsed);

            workspace?.classList.toggle("sidebar-left-collapsed", isCollapsed);
            if (sidebar) {
                sidebar.setAttribute("aria-hidden", String(isCollapsed));
            }
            if (topBtn) {
                topBtn.setAttribute("aria-expanded", String(!isCollapsed));
                topBtn.classList.toggle("active", !isCollapsed);
                topBtn.title = isCollapsed
                    ? "Mostrar menú de líneas y filtros (tecla [)"
                    : "Ocultar menú de líneas y filtros (tecla [)";
            }
            if (floatBtn) {
                floatBtn.setAttribute("aria-expanded", String(!isCollapsed));
                floatBtn.title = isCollapsed
                    ? "Mostrar directorio de líneas y filtros (tecla [)"
                    : "Ocultar directorio de líneas y filtros (tecla [)";
                const chevron = floatBtn.querySelector(".float-toggle-chevron");
                if (chevron) chevron.textContent = isCollapsed ? "›" : "‹";
            }
            if (persist) {
                try {
                    localStorage.setItem(LEFT_SIDEBAR_STORAGE_KEY, isCollapsed ? "1" : "0");
                } catch (e) {}
            }
            if (NetworkStore.viewMode === "geo" && typeof GeoMapEngine !== "undefined" && GeoMapEngine.map) {
                setTimeout(() => GeoMapEngine.map?.invalidateSize(), 240);
            }
        },

        toggleLeftSidebar() {
            const workspace = document.getElementById("mainWorkspace") || document.querySelector(".workspace");
            const currentlyCollapsed = Boolean(workspace?.classList.contains("sidebar-left-collapsed"));
            this.setLeftSidebarCollapsed(!currentlyCollapsed);
        },

        initLeftSidebarToggle() {
            let savedCollapsed = false;
            try {
                savedCollapsed = localStorage.getItem(LEFT_SIDEBAR_STORAGE_KEY) === "1";
            } catch (e) {}
            this.setLeftSidebarCollapsed(savedCollapsed, { persist: false });

            document.getElementById("btnToggleLeftSidebar")?.addEventListener("click", () => {
                this.toggleLeftSidebar();
            });
            document.getElementById("btnFloatToggleLeftSidebar")?.addEventListener("click", () => {
                this.toggleLeftSidebar();
            });
        },

        renderLegendTags() {
            const row = document.getElementById("legendIconTagsRow");
            if (!row) return;
            row.innerHTML = `<span class="legend-subtitle" style="margin:0;">Tags Estación:</span>` +
                STATION_ICON_TAGS.map(t => `
                    <span class="legend-tag-pill">
                        ${renderInlineTagShieldSvg(t, 14)}
                        <span>${escapeHtml(t.label)}</span>
                    </span>
                `).join("");
        },

        renderTagSelectorButtons(activeTags, actionClass) {
            const set = new Set(Array.isArray(activeTags) ? activeTags : []);
            return STATION_ICON_TAGS.map(t => {
                const isOn = set.has(t.id);
                return `
                    <button type="button" class="tag-chip-btn ${isOn ? 'active' : ''} ${actionClass}"
                            data-tag-id="${t.id}" aria-pressed="${isOn}">
                        <span class="tag-chip-icon">${renderInlineTagShieldSvg(t, 18)}</span>
                        <span>${escapeHtml(t.label)}</span>
                    </button>
                `;
            }).join("");
        },

        renderTerminalLinesControlHtml(st, chipActionClass, addBtnClass, selectClass) {
            const activeSet = new Set(Array.isArray(st.terminal_lines) ? st.terminal_lines : []);
            const candidateCodes = [];
            for (const c of (st.lines || [])) {
                if (!candidateCodes.includes(c)) candidateCodes.push(c);
            }
            for (const c of activeSet) {
                if (!candidateCodes.includes(c)) candidateCodes.push(c);
            }

            const chipsHtml = candidateCodes.map(code => {
                const ln = NetworkStore.linesByCode.get(code);
                const bg = ln ? ln.color : "#475569";
                const fg = getBadgeTextColor(bg, "#FFFFFF");
                const isOn = activeSet.has(code);
                return `
                    <button type="button" class="terminal-line-chip ${isOn ? 'active' : ''} ${chipActionClass}"
                            data-line-code="${escapeHtml(code)}" aria-pressed="${isOn}"
                            title="${isOn ? 'Quitar como terminal de Línea ' + escapeHtml(code) : 'Marcar como terminal de Línea ' + escapeHtml(code)}">
                        <span class="terminal-num-dot" style="background:${bg}; color:${fg};">${escapeHtml(code)}</span>
                        <span>${isOn ? 'Terminal ✓' : 'Marcar Terminal'}</span>
                    </button>
                `;
            }).join("");

            const allLinesOpts = `<option value="">+ Asignar terminal de otra línea (1-22, A-G, S1-S5)...</option>` +
                NetworkStore.lines.map(l => {
                    const mark = activeSet.has(l.code) ? " [Activa]" : "";
                    return `<option value="${escapeHtml(l.code)}">${escapeHtml(l.name)}${mark}</option>`;
                }).join("");

            return `
                <div class="terminal-lines-editor" data-station-id="${st.id}">
                    <div class="terminal-badges-active-row">
                        ${chipsHtml || '<span style="font-size:11px;color:var(--text-muted);">Sin líneas asignadas como terminal.</span>'}
                    </div>
                    <div class="terminal-assign-other-row">
                        <select class="form-control ${selectClass}">${allLinesOpts}</select>
                        <button type="button" class="btn-secondary btn-xs ${addBtnClass}">Asignar</button>
                    </div>
                </div>
            `;
        },

        switchRightTab(tabName) {
            document.querySelectorAll(".rtab-btn").forEach(btn => {
                const active = btn.dataset.rtab === tabName;
                btn.classList.toggle("active", active);
                btn.setAttribute("aria-selected", String(active));
            });
            const mapPanels = {
                pcco: "panelPcco",
                planner: "panelPlanner",
                inspector: "panelInspector",
                metrics: "panelMetrics",
                editor: "panelEditor"
            };
            Object.entries(mapPanels).forEach(([k, id]) => {
                const el = document.getElementById(id);
                if (el) el.classList.toggle("hidden", k !== tabName);
            });
        },

        renderLinesDirectory() {
            const container = document.getElementById("linesDirectoryList");
            if (!container) return;

            const filtered = NetworkStore.lines.filter(ln => {
                if (NetworkStore.networkFilter !== "all" && ln.network_type !== NetworkStore.networkFilter) {
                    return false;
                }
                return true;
            });

            const visibleCount = filtered.filter(l => !NetworkStore.isLineHidden(l.code)).length;
            const countLbl = document.getElementById("linesCountLabel");
            if (countLbl) {
                countLbl.textContent = NetworkStore.hiddenLines.size > 0
                    ? `DIRECTORIO DE LÍNEAS (${visibleCount}/${filtered.length} vis)`
                    : `DIRECTORIO DE LÍNEAS (${filtered.length})`;
            }

            let html = "";
            for (const ln of filtered) {
                const isSelected = NetworkStore.isolatedLineCode === ln.code;
                const isDimmed = NetworkStore.isolatedLineCode && !isSelected;
                const isHidden = NetworkStore.isLineHidden(ln.code);
                const isBrt = ln.network_type === "bus_articulado";
                const freqText = ln.premium_frequency_seconds
                    ? `Ord ${ln.frequency_seconds}s · Prem ${ln.premium_frequency_seconds}s`
                    : `Cada ${ln.frequency_seconds}s`;

                html += `
                    <div class="line-card ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''}"
                         data-line-code="${ln.code}" role="listitem" tabindex="0">
                        <span class="line-badge ${isBrt ? 'brt-badge' : ''}"
                              style="background-color:${ln.color}; color:${ln.text_color};">
                            ${escapeHtml(ln.code)}
                        </span>
                        <div class="line-card-body">
                            <div class="line-card-top">
                                <span class="line-card-title">${escapeHtml(ln.name)}</span>
                                <div class="line-card-actions" style="display:flex; align-items:center; gap:6px;">
                                    <input type="color" class="line-color-quick-picker"
                                           data-line-code="${escapeHtml(ln.code)}"
                                           value="${escapeHtml(normalizeHexColor(ln.color) || "#0052FF")}"
                                           title="Cambiar color de ${escapeHtml(ln.name)}">
                                    <button type="button" class="line-vis-btn ${isHidden ? 'hidden-state' : ''}"
                                            data-action="toggle-line-vis" data-line-code="${escapeHtml(ln.code)}"
                                            title="${isHidden ? 'Mostrar línea en el plano' : 'Ocultar línea del plano'}">
                                        ${isHidden
                                            ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`
                                            : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`
                                        }
                                    </button>
                                    <span class="status-dot ${ln.status}" title="${escapeHtml(ln.status_label)}"></span>
                                </div>
                            </div>
                            ${ln.route_title && ln.route_title !== ln.name ? `<div class="line-card-route">${escapeHtml(ln.route_title)}</div>` : ""}
                            <div class="line-card-meta tabular">
                                <span>${ln.operational_stations_count}/${ln.declared_stations_count} est.</span>
                                <span>·</span>
                                <span>${ln.length_km} km</span>
                                <span>·</span>
                                <span>${freqText}</span>
                            </div>
                        </div>
                    </div>
                `;
            }
            container.innerHTML = html;
        },

        renderAlertsPanel() {
            const listEl = document.getElementById("pccoAlertsList");
            if (!listEl) return;

            const activeAlerts = NetworkStore.alerts.filter(a => a.is_active);
            const activeCount = activeAlerts.length;
            const kpiAlerts = document.getElementById("kpiActiveAlerts");
            if (kpiAlerts) kpiAlerts.textContent = String(activeCount);

            const healthTitle = document.getElementById("networkHealthTitle");
            const healthBadge = document.getElementById("networkHealthBadge");
            if (healthTitle && healthBadge) {
                const critCount = activeAlerts.filter(a => a.severity === "critical").length;
                if (critCount > 0) {
                    healthTitle.textContent = "Alerta Crítica / Marcha de Seguridad";
                    healthBadge.textContent = `${Math.max(82, 98.4 - activeCount * 1.4).toFixed(1).replace(".", ",")}% DISP.`;
                    healthBadge.className = "health-badge caution";
                } else if (activeCount > 3) {
                    healthTitle.textContent = "Regulación Activa Multi-Línea";
                    healthBadge.textContent = `${Math.max(88, 98.4 - activeCount * 0.9).toFixed(1).replace(".", ",")}% DISP.`;
                    healthBadge.className = "health-badge caution";
                } else {
                    healthTitle.textContent = "Operación Nominal Controlada";
                    healthBadge.textContent = "98,4% DISP.";
                    healthBadge.className = "health-badge nominal";
                }
            }

            const filter = NetworkStore.alertFilter || "all";
            const filtered = NetworkStore.alerts.filter(a => {
                if (filter === "active") return a.is_active;
                if (filter === "crowding") return a.category === "crowding";
                if (filter === "weather") return a.category === "weather";
                if (filter === "critical") return a.severity === "critical" && a.is_active;
                return true;
            });

            let html = "";
            for (const a of filtered) {
                const badgeHtml = a.line_code
                    ? `<span class="line-badge-sm" style="background:${a.line_color || "#475569"}; color:#fff;">${escapeHtml(a.line_code)}</span>`
                    : `<span class="line-badge-sm" style="background:#0284C7; color:#fff;">CLIMA</span>`;
                const ageText = RealtimeAlertEngine.formatAgeText(a);
                const phaseText = RealtimeAlertEngine.getPhaseLabel(a);
                const remainingSec = RealtimeAlertEngine.getRemainingSec(a);
                let countdownHtml = "";
                let ttlBarHtml = "";
                if (remainingSec !== null && a.ttlSec > 0) {
                    const remStr = remainingSec >= 60
                        ? `${Math.floor(remainingSec / 60)}m ${remainingSec % 60}s`
                        : `${remainingSec}s`;
                    const elapsedPct = Math.min(100, Math.max(4, Math.round(((a.ttlSec - remainingSec) / a.ttlSec) * 100)));
                    countdownHtml = `<span class="alert-countdown-pill" title="Resolución automática programada">⏱ ${remStr}</span>`;
                    ttlBarHtml = `<div class="alert-ttl-bar"><div class="alert-ttl-fill" style="width:${elapsedPct}%"></div></div>`;
                }
                const stationAttr = a.station_id ? `data-focus-station-id="${a.station_id}"` : "";
                const clickableCls = a.station_id ? "clickable" : "";
                const dispatchQuickBtn = (a.is_active && a.category === "crowding" && a.line_code)
                    ? `<button type="button" class="btn-primary btn-xs js-dispatch-from-alert" data-line-code="${escapeHtml(a.line_code)}" data-extra-trains="${Number(a.recommended_extra_trains || 2)}" data-station-id="${a.station_id || ""}" title="Enviar trenes de refuerzo desde cocheras para desahogar andenes">🚆 Enviar +${Number(a.recommended_extra_trains || 2)}</button>`
                    : "";
                html += `
                    <article class="alert-card severity-${a.severity} ${clickableCls}" data-alert-id="${escapeHtml(String(a.id))}" ${stationAttr}>
                        <div class="alert-card-head">
                            <div style="display:flex; align-items:center; gap:6px; min-width:0;">
                                ${badgeHtml}
                                <h4 class="alert-card-title">${escapeHtml(a.title)}</h4>
                            </div>
                            <div style="display:flex; align-items:center; gap:4px; flex-shrink:0;">
                                ${dispatchQuickBtn}
                                <button type="button" class="btn-secondary btn-xs js-toggle-alert" data-alert-id="${escapeHtml(String(a.id))}">
                                    ${a.is_active ? "Resolver" : "Reactivar"}
                                </button>
                            </div>
                        </div>
                        <p class="alert-card-desc">${escapeHtml(a.description)}</p>
                        <div class="alert-card-foot tabular">
                            <span>${escapeHtml(a.category_label)} · Vel: ${Math.round((a.speed_factor ?? 1) * 100)}% <em class="alert-phase-pill">${escapeHtml(phaseText)}</em>${countdownHtml}</span>
                            <span>${escapeHtml(a.created_at || "")}${ageText ? " · " + escapeHtml(ageText) : ""}</span>
                        </div>
                        ${ttlBarHtml}
                    </article>
                `;
            }
            listEl.innerHTML = html || `<p class="form-hint" style="padding:10px; text-align:center;">Sin alertas en el filtro actual.</p>`;
        },

        renderMetricsTab() {
            const container = document.getElementById("lineMetricsContainer");
            if (!container) return;

            const metricsMap = (typeof DemandAndDispatchEngine !== "undefined")
                ? DemandAndDispatchEngine.latestMetricsByLine
                : new Map();

            // Calcular ocupación media ponderada de líneas operativas
            const opLines = NetworkStore.lines.filter(l => l.status !== "construction" && l.status !== "suspended" && (l.operational_stations_count || 0) >= 2);
            const avgOcc = Math.round(
                opLines.reduce((acc, l) => {
                    const live = metricsMap.get(l.code);
                    return acc + (live ? live.liveOccupancyPct : (l.current_occupancy_pct || 0));
                }, 0) / Math.max(1, opLines.length)
            );
            const occEl = document.getElementById("kpiAvgOccupancy");
            if (occEl) occEl.textContent = `${avgOcc}%`;

            // Renderizar resumen metropolitano 35M (Circuito Periférico + Periferia + Viajes)
            const zonesEl = document.getElementById("demandZonesOverview");
            if (zonesEl) {
                const analytics = NetworkStore.ridershipAnalytics || {};
                const popTotalM = ((analytics.metropolitan_population || 35_000_000) / 1_000_000).toFixed(1);
                const realAnnualM = analytics.total_annual_ridership_real_millions
                    ?? NetworkStore.lines.reduce((s, l) => s + Number(l.annual_ridership_millions || 0), 0).toFixed(1);
                const dailyTotal = analytics.system_daily_weekday_passengers
                    ?? Math.round((Number(realAnnualM) * 1_000_000) / 300);
                const covInside = analytics.coverage_inside_ring_pct ?? 90.0;
                const covPeriph = analytics.coverage_periphery_pct ?? 88.0;
                const covTotal = analytics.total_coverage_pct ?? 89.5;
                const zones = Array.isArray(analytics.zones_breakdown) ? analytics.zones_breakdown : [];
                const tripPatterns = Array.isArray(analytics.trip_patterns) ? analytics.trip_patterns : [];
                const scenarioInfo = (typeof DemandAndDispatchEngine !== "undefined")
                    ? DemandAndDispatchEngine.getActiveScenarioProfile()
                    : { label: "Operación Estándar", mult: 1.0 };

                const zonesHtml = zones.map(z => {
                    const popM = (z.population / 1_000_000).toFixed(2);
                    const isPeriph = z.group === "periphery";
                    return `
                        <div class="zone-coverage-row" title="${escapeHtml(z.trip_desc || "")}">
                            <div class="zone-coverage-head">
                                <span>${escapeHtml(z.label)}</span>
                                <strong class="tabular">${popM}M hab. · Cob. ${z.coverage_pct}% (${z.operational_stations} est.)</strong>
                            </div>
                            <div class="zone-bar-track">
                                <div class="zone-bar-fill ${isPeriph ? "periphery" : ""}" style="width:${Math.min(100, z.coverage_pct)}%"></div>
                            </div>
                        </div>
                    `;
                }).join("");

                const tripsHtml = tripPatterns.map(tp =>
                    `<span class="trip-pattern-chip tabular">${escapeHtml(tp.label)}: <strong>${tp.share_pct}%</strong></span>`
                ).join("");

                zonesEl.innerHTML = `
                    <div class="demand-kpi-grid tabular">
                        <div class="demand-kpi-box">
                            <span>Demanda Red (${popTotalM}M hab.)</span>
                            <strong>${Number(realAnnualM).toLocaleString("es-MX")}M/año</strong>
                            <em>${Number(dailyTotal).toLocaleString("es-MX")} viajes/día laboral</em>
                        </div>
                        <div class="demand-kpi-box">
                            <span>Cobertura Ciudad + Periferia</span>
                            <strong>${covTotal}% (${escapeHtml(scenarioInfo.label)})</strong>
                            <em>Interior Anillo A: ${covInside}% · Periferia: ${covPeriph}%</em>
                        </div>
                    </div>
                    ${zonesHtml ? `<div class="zone-coverage-list">${zonesHtml}</div>` : ""}
                    ${tripsHtml ? `<div class="trip-patterns-row">${tripsHtml}</div>` : ""}
                `;
            }

            let html = "";
            for (const ln of NetworkStore.lines) {
                const live = metricsMap.get(ln.code);
                const occPct = live ? live.liveOccupancyPct : (ln.current_occupancy_pct || 0);
                const extraCount = typeof TrainSimulationEngine !== "undefined" ? TrainSimulationEngine.getExtraTrainCount(ln.code) : 0;
                const recExtra = live ? live.recommendedExtraTrains : (ln.recommended_extra_trains || 0);
                const demandPphpd = live ? live.demandPphpd : (ln.peak_hour_pphpd || 0);
                const effCap = live ? live.effectiveCapacityPphpd : (ln.hourly_capacity_pphpd || 0);
                const effFreq = live ? live.effectiveFreqSec : (ln.frequency_seconds || 180);
                const dailyPax = ln.daily_passengers_weekday_35m || Math.round(((ln.annual_ridership_millions || 0) * 1_000_000) / 300);
                const isConst = ln.status === "construction" || (ln.operational_stations_count || 0) < 2;

                const occColor = occPct >= 100
                    ? "var(--status-crit)"
                    : (occPct >= 85 ? "var(--status-warn)" : "var(--status-ok)");
                const rowStatusCls = occPct >= 105 ? " critical-crowded" : (occPct >= 95 ? " overcrowded" : "");
                const unitLabel = ln.network_type === "bus_articulado" ? "BRT" : "trenes";
                const dispatchBtnHtml = isConst
                    ? `<span class="construction-pill">🚧 En Construcción · Demanda latente ${ln.latent_annual_ridership_millions || 160}M/año</span>`
                    : `
                        <div style="display:flex; gap:5px; align-items:center;">
                            ${recExtra > 0 ? `
                                <button type="button" class="btn-primary btn-xs js-dispatch-line-trains" data-line-code="${escapeHtml(ln.code)}" data-extra-trains="${recExtra}">
                                    🚆 Enviar +${recExtra} ${unitLabel}
                                </button>
                            ` : `
                                <button type="button" class="btn-secondary btn-xs js-dispatch-line-trains" data-line-code="${escapeHtml(ln.code)}" data-extra-trains="1" title="Enviar 1 unidad de refuerzo adicional">
                                    +1 Refuerzo
                                </button>
                            `}
                            ${extraCount > 0 ? `
                                <button type="button" class="btn-secondary btn-xs js-recall-line-trains" data-line-code="${escapeHtml(ln.code)}" title="Retirar trenes de refuerzo a cocheras">
                                    ↩ Retirar (${extraCount})
                                </button>
                            ` : ""}
                        </div>
                    `;

                html += `
                    <div class="metric-line-row${rowStatusCls}">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                            <div style="display:flex; align-items:center; gap:6px; min-width:0; flex-wrap:wrap;">
                                <span class="line-badge-sm" style="background:${ln.color}; color:${ln.text_color};">${escapeHtml(ln.code)}</span>
                                <strong>${escapeHtml(ln.name)}</strong>
                                ${ln.zone_role ? `<span class="metric-role-tag">${escapeHtml(ln.zone_role)}</span>` : ""}
                                ${extraCount > 0 ? `<span class="reinforcement-badge">+${extraCount} en vía</span>` : ""}
                            </div>
                            <button type="button" class="text-link-btn js-jump-edit-line" data-line-code="${escapeHtml(ln.code)}">Editar</button>
                        </div>
                        <div style="display:flex; justify-content:space-between; font-size:11px; color:var(--text-secondary); gap:6px; flex-wrap:wrap;" class="tabular">
                            <span>Ocupación: <strong>${occPct}%</strong> · ${ln.annual_ridership_millions}M/año (${Number(dailyPax).toLocaleString("es-MX")}/día)</span>
                            <span>Frec: ${effFreq}s · ${Number(demandPphpd).toLocaleString("es-MX")}/${Number(effCap).toLocaleString("es-MX")} pax/h</span>
                        </div>
                        <div class="occupancy-bar-track">
                            <div class="occupancy-bar-fill" style="width:${Math.min(100, occPct)}%; background:${occColor};"></div>
                        </div>
                        <div class="metric-dispatch-row tabular">
                            <span style="font-size:10px; color:var(--text-muted);">${escapeHtml(ln.trip_profile || `R mín ${ln.min_curve_radius_m} m · Vel. ${ln.max_speed_kmh} km/h`)}</span>
                            ${dispatchBtnHtml}
                        </div>
                    </div>
                `;
            }
            container.innerHTML = html;
        },

        selectStation(stationId) {
            const st = NetworkStore.stationsById.get(stationId);
            if (!st) return;

            const prevSelectedId = NetworkStore.selectedStationId;
            NetworkStore.selectedStationId = stationId;
            NetworkStore.selectedTrainId = null;
            if (SchematicMapEngine.updateStationSelectionUI) {
                SchematicMapEngine.updateStationSelectionUI(prevSelectedId, stationId);
            } else {
                SchematicMapEngine.renderTracksAndStations();
            }
            this.updateCorrespondenceSelectedStation(st);

            // Sincronizar selección en formularios de edición si el panel editor está abierto
            const corrStationSel = document.getElementById("corrStationSelect");
            const corrNameEl = document.getElementById("corrSelectedStationName");
            if (corrStationSel && corrStationSel.value !== String(stationId)) {
                corrStationSel.value = String(stationId);
                this.updateTargetLinesForStation(stationId);
            }
            if (corrNameEl && st) {
                corrNameEl.textContent = st.name;
            }
            const edStationId = document.getElementById("editStationId");
            if (edStationId) {
                edStationId.value = String(stationId);
            }
            this.loadStationIntoEditor(stationId);

            // Sincronizar la línea asociada a la estación en todos los apartados del editor
            const stationLines = Array.isArray(st.lines) ? st.lines : [];
            if (stationLines.length > 0) {
                const targetLineCode = (NetworkStore.isolatedLineCode && stationLines.includes(NetworkStore.isolatedLineCode))
                    ? NetworkStore.isolatedLineCode
                    : stationLines[0];

                const edLineSel = document.getElementById("editLineSelect");
                if (edLineSel && edLineSel.value !== String(targetLineCode)) {
                    edLineSel.value = String(targetLineCode);
                    this.loadLineIntoEditor(targetLineCode);
                }
                const newSegLineSel = document.getElementById("newSegmentLineSelect");
                if (newSegLineSel && newSegLineSel.value !== String(targetLineCode)) {
                    newSegLineSel.value = String(targetLineCode);
                }
                const modalCorrLineSel = document.getElementById("modalCorrLineSelect");
                if (modalCorrLineSel) {
                    modalCorrLineSel.value = String(targetLineCode);
                }
                this.renderInfraSegmentsEditor(targetLineCode);
            }

            const panelEditor = document.getElementById("panelEditor");
            const isEditorActive = panelEditor && !panelEditor.classList.contains("hidden");
            if (!isEditorActive) {
                this.switchRightTab("inspector");
            }

            document.getElementById("inspectorEmptyState")?.classList.add("hidden");
            document.getElementById("trainInspectorContent")?.classList.add("hidden");
            const contentEl = document.getElementById("stationInspectorContent");
            if (!contentEl) return;
            contentEl.classList.remove("hidden");

            const servedCodes = Array.isArray(st.lines) ? st.lines : [];
            const constSummary = SchematicMapEngine.getStationConstructionSummary(st);
            const isStationConst = st.operational_status === "construction";
            const badgesHtml = servedCodes.map(code => {
                const ln = NetworkStore.linesByCode.get(code);
                const bg = ln ? ln.color : "#475569";
                const fg = ln ? ln.text_color : "#ffffff";
                const lStat = SchematicMapEngine.getStationLineStatus(st, code);
                const isLConst = lStat === "construction";
                return `<button type="button" class="line-badge-sm js-isolate-line" data-line-code="${escapeHtml(code)}" style="background:${bg}; color:${fg}; cursor:pointer;${isLConst ? " outline:2px dashed #D97706; outline-offset:1px;" : ""}" title="${isLConst ? "Correspondencia en Construcción" : "Aislar Línea " + escapeHtml(code)}">${escapeHtml(code)}${isLConst ? " 🚧" : ""}</button>`;
            }).join("");

            const linesListHtml = servedCodes.length > 0
                ? servedCodes.map(code => {
                    const ln = NetworkStore.linesByCode.get(code);
                    const bg = ln ? ln.color : "#475569";
                    const fg = ln ? ln.text_color : "#ffffff";
                    const lineStatus = SchematicMapEngine.getStationLineStatus(st, code);
                    const isLineConst = lineStatus === "construction";
                    return `
                        <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; padding:5px 8px; background:var(--bg-subtle); border:1px solid ${isLineConst ? "rgba(245, 158, 11, 0.5)" : "var(--border-hairline)"}; border-radius:4px; margin-bottom:4px;">
                            <div style="display:flex; align-items:center; gap:6px; min-width:0; flex:1;">
                                <span class="line-badge-sm" style="background:${bg}; color:${fg};">${escapeHtml(code)}</span>
                                <span style="font-size:11px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(ln ? ln.name : `Línea ${code}`)}</span>
                                ${isLineConst ? `<span class="construction-pill">🚧 En Obra</span>` : ""}
                            </div>
                            <div style="display:flex; align-items:center; gap:4px; flex-shrink:0;">
                                <button type="button" class="btn-secondary btn-xs js-toggle-corr-line-construction" data-station-id="${st.id}" data-line-code="${escapeHtml(code)}" style="color:${isLineConst ? "#16A34A" : "#D97706"}; padding:2px 7px; font-size:11px; font-weight:600;" title="${isLineConst ? "Marcar esta correspondencia como operativa" : "Poner esta correspondencia en construcción"}">
                                    ${isLineConst ? "✓ Activar" : "🚧 Obra"}
                                </button>
                                <button type="button" class="btn-secondary btn-xs js-disconnect-line-btn" data-station-id="${st.id}" data-line-code="${escapeHtml(code)}" style="color:#ef4444; padding:2px 7px; font-size:11px;" title="Quitar correspondencia de esta línea">
                                    ✕ Quitar
                                </button>
                            </div>
                        </div>
                    `;
                }).join("")
                : `<p class="form-hint" style="margin:4px 0 8px;">Estación independiente (huérfana) sin líneas asignadas.</p>`;

            const blueprintSvg = BlueprintRenderer.renderCrossSectionSvg(st);
            const tagButtonsHtml = this.renderTagSelectorButtons(st.icon_tags, "js-inspector-toggle-tag");
            const terminalControlHtml = this.renderTerminalLinesControlHtml(
                st,
                "js-inspector-toggle-terminal",
                "js-inspector-add-terminal",
                "js-inspector-terminal-select"
            );

            // Sección EXCLUSIVA para sistemas BRT (bus_articulado): terminales ramal y extensiones multi-dirección
            const servedBrtLines = servedCodes
                .map(c => NetworkStore.linesByCode.get(c))
                .filter(ln => ln && ln.network_type === "bus_articulado");
            const allBrtLines = NetworkStore.lines.filter(ln => ln.network_type === "bus_articulado");
            const isOnBrtSystem = servedBrtLines.length > 0;
            const brtCandidateLines = servedBrtLines.length > 0 ? servedBrtLines : allBrtLines;
            let brtRamalSectionHtml = "";
            if (isOnBrtSystem) {
                const brtLineBadges = servedBrtLines.map(ln => {
                    const cg = ln.custom_geometry || {};
                    const termIds = new Set((cg.brt_branch_terminals || []).map(Number));
                    const isRamalTerm = termIds.has(Number(st.id));
                    const activeBranches = Object.entries(cg.brt_branches || {}).filter(([, info]) =>
                        info && Number(info.terminal_station_id) === Number(st.id)
                    );
                    return `
                        <div class="brt-branch-row">
                            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                                <span class="line-badge-sm brt-badge" style="background:${ln.color}; color:${ln.text_color};">${escapeHtml(ln.code)}</span>
                                <span style="font-size:11px; font-weight:700;">${isRamalTerm ? "⑂ Terminal Ramal activa" : "Estación troncal BRT"}</span>
                                ${activeBranches.map(([, bInfo]) => `<span class="autosave-pill">${escapeHtml(bInfo.label || "Ramal")}</span>`).join("")}
                            </div>
                            <button type="button" class="btn-secondary btn-xs js-toggle-brt-branch-term"
                                    data-station-id="${st.id}" data-line-code="${escapeHtml(ln.code)}">
                                ${isRamalTerm ? "Quitar Term. Ramal" : "⑂ Fijar Terminal Ramal"}
                            </button>
                        </div>
                    `;
                }).join("");
                const lineOpts = brtCandidateLines.map(ln =>
                    `<option value="${escapeHtml(ln.code)}">${escapeHtml(ln.code)} · ${escapeHtml(ln.name)}</option>`
                ).join("");
                brtRamalSectionHtml = `
                    <div class="brt-branch-box">
                        <span class="section-eyebrow">⑂ TERMINAL RAMAL Y EXTENSIONES BRT (SOLO AUTOBUSES ARTICULADOS)</span>
                        <p class="form-hint" style="margin:2px 0 8px;">Marca esta estación como Terminal Ramal en BRT y traza extensiones hacia cualquier punto cardinal (Norte, Oriente, Sur, Poniente) sin restringirte a un trazo recto.</p>
                        <div class="brt-branches-list">${brtLineBadges}</div>
                        <div class="editor-grid-2" style="margin-top:8px; gap:6px;">
                            <select id="brtBranchLineSel" style="font-size:11px; padding:5px 7px;">${lineOpts}</select>
                            <select id="brtBranchDirSel" style="font-size:11px; padding:5px 7px;">
                                <option value="Norte">Hacia el Norte</option>
                                <option value="Oriente">Hacia el Oriente</option>
                                <option value="Sur">Hacia el Sur</option>
                                <option value="Poniente">Hacia el Poniente</option>
                                <option value="Norponiente">Hacia el Norponiente</option>
                                <option value="Suroriente">Hacia el Suroriente</option>
                            </select>
                        </div>
                        <div style="display:flex; gap:6px; margin-top:6px;">
                            <input type="text" id="brtBranchCustomLabel" placeholder="Nombre opcional (ej. Ramal Norte)" style="flex:1; font-size:11px; padding:5px 8px;">
                            <button type="button" class="btn-primary btn-xs js-create-brt-branch" data-station-id="${st.id}">
                                ⑂ Crear y Trazar Ramal
                            </button>
                        </div>
                    </div>
                `;
            }

            contentEl.innerHTML = `
                <div class="inspector-card">
                    <div class="inspector-header">
                        <div style="flex:1; min-width:0;">
                            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
                                <span class="section-eyebrow">ESTACIÓN · CÓDIGO ${escapeHtml(st.code)}</span>
                                <span id="inspectorInlineSaveStatus" class="autosave-pill"></span>
                            </div>
                            <input type="text" id="inspectorInlineStationName" class="inspector-inline-name-input"
                                   value="${escapeHtml(st.name)}" data-station-id="${st.id}"
                                   title="Escribe para autoguardar el nombre de la estación" aria-label="Nombre de estación">
                            <div class="served-lines-row">${badgesHtml}</div>
                        </div>
                        <div style="display:flex; flex-direction:column; gap:6px; align-items:flex-end;">
                            <button type="button" class="btn-secondary btn-xs js-open-station-editor" data-station-id="${st.id}">
                                Editar Estación
                            </button>
                            <button type="button" class="btn-secondary btn-xs js-auto-align-station-btn" data-station-id="${st.id}" style="color:var(--accent-blue); font-weight:600;" title="Alinear estación a 0°, 45° o 90° con sus tramos conectados">
                                ⚡ Auto-alinear Recto
                            </button>
                            <button type="button" class="btn-secondary btn-xs js-toggle-station-construction" data-station-id="${st.id}" style="color:${isStationConst ? "#16A34A" : "#D97706"}; font-weight:600;" title="${isStationConst ? "Reactivar estación en operación" : "Poner estación en construcción"}">
                                ${isStationConst ? "✓ Marcar Operativa" : "🚧 En Construcción"}
                            </button>
                            ${servedCodes.length >= 10 ? `
                                <span style="font-size:10px; font-weight:700; color:#b91c1c; background:#fee2e2; padding:3px 6px; border-radius:4px;">
                                    Máx. 10 correspondencias
                                </span>
                            ` : `
                                <button type="button" class="btn-secondary btn-xs js-quick-add-corr" data-station-id="${st.id}" style="color:var(--accent-blue); font-weight:600;">
                                    ⇄ Añadir a Línea (${servedCodes.length}/10)
                                </button>
                            `}
                            <button type="button" class="btn-secondary btn-xs js-connect-from-station" data-station-id="${st.id}" style="color:var(--accent-blue); font-weight:600;" title="Trazar y unir estaciones estilo MetroMapMaker">
                                🔗 Trazar Línea
                            </button>
                            <button type="button" class="btn-secondary btn-xs js-add-corridor-from-station" data-station-id="${st.id}" style="color:var(--accent-blue); font-weight:600;" title="Crear pasillo de correspondencia peatonal con otra estación">
                                🚶 Pasillo
                            </button>
                            <button type="button" class="btn-secondary btn-xs js-delete-station-btn" data-station-id="${st.id}" style="color:#ef4444; font-weight:600;">
                                🗑 Eliminar
                            </button>
                        </div>
                    </div>

                    <div>
                        <span class="section-eyebrow">LÍNEAS ASIGNADAS Y CORRESPONDENCIAS (${servedCodes.length}/10)</span>
                        ${linesListHtml}
                    </div>
                    ${(() => {
                        const corridors = NetworkStore.getCorridorsForStation(st.id);
                        if (!corridors || corridors.length === 0) return "";
                        return `
                            <div style="margin-top:10px;">
                                <span class="section-eyebrow">PASILLOS DE CORRESPONDENCIA PEATONAL (${corridors.length})</span>
                                ${corridors.map(c => {
                                    const s1Id = Number(c.station1_id || c.from_station_id || c.fromStationId);
                                    const s2Id = Number(c.station2_id || c.to_station_id || c.toStationId);
                                    const otherId = (s1Id === st.id) ? s2Id : s1Id;
                                    const otherSt = NetworkStore.stationsById.get(otherId);
                                    const otherName = otherSt ? otherSt.name : `Estación #${otherId}`;
                                    const isCorrConst = c.status === "construction" || c.operational_status === "construction";
                                    return `
                                        <div class="corridor-item" style="display:flex; align-items:center; justify-content:space-between; gap:6px; padding:5px 8px; background:var(--bg-subtle); border:1px solid ${isCorrConst ? "rgba(245, 158, 11, 0.5)" : "var(--border-hairline)"}; border-radius:4px; margin-bottom:4px;">
                                            <div style="display:flex; align-items:center; gap:6px; min-width:0; flex:1; flex-wrap:wrap;">
                                                <span style="font-size:12px;">${isCorrConst ? "🚧" : "🚶"}</span>
                                                <span style="font-size:11px; font-weight:600;">⇄ ${escapeHtml(otherName)} (${c.distance_meters || 120}m · ~${c.walking_minutes || 2}min)</span>
                                                ${isCorrConst ? `<span class="construction-pill">En Obra</span>` : ""}
                                            </div>
                                            <div style="display:flex; align-items:center; gap:4px; flex-shrink:0;">
                                                <button type="button" class="btn-secondary btn-xs js-snap-corridor-btn" data-corridor-id="${escapeHtml(c.id)}" style="color:var(--accent-blue); padding:2px 6px; font-size:11px;" title="Auto-alinear pasillo a 0° / 45° / 90°">
                                                    ⚡
                                                </button>
                                                <button type="button" class="btn-secondary btn-xs js-toggle-corridor-construction-btn" data-corridor-id="${escapeHtml(c.id)}" style="color:${isCorrConst ? "#16A34A" : "#D97706"}; padding:2px 6px; font-size:11px;" title="${isCorrConst ? "Marcar pasillo operativo" : "Poner pasillo en construcción"}">
                                                    ${isCorrConst ? "✓" : "🚧"}
                                                </button>
                                                <button type="button" class="btn-secondary btn-xs js-delete-corridor-btn" data-corridor-id="${escapeHtml(c.id)}" style="color:#ef4444; padding:2px 7px; font-size:11px;" title="Eliminar pasillo">
                                                    ✕ Quitar
                                                </button>
                                            </div>
                                        </div>
                                    `;
                                }).join("")}
                            </div>
                        `;
                    })()}

                    <div>
                        <span class="section-eyebrow">TERMINAL DE LÍNEA (ICONO CON NÚMERO AL LADO)</span>
                        ${terminalControlHtml}
                    </div>
                    ${brtRamalSectionHtml}

                    <div>
                        <span class="section-eyebrow">TAGS CON ICONOS A UN COSTADO DE LA ESTACIÓN</span>
                        <div class="tag-toggle-grid" data-station-id="${st.id}">
                            ${tagButtonsHtml}
                        </div>
                    </div>

                    <div>
                        <span class="section-eyebrow">PRÓXIMOS TRENES Y TIEMPOS ESTIMADOS</span>
                        <div class="arrivals-board tabular" id="liveStationArrivalsBoard" style="margin-top:5px;">
                            <!-- Calculado en tiempo real -->
                        </div>
                    </div>

                    <div class="blueprint-box">
                        <div class="blueprint-title-row">
                            <span>PLANO DE INGENIERÍA Y ARQUITECTURA</span>
                            <span>COTA: ${st.depth_meters} m</span>
                        </div>
                        <div class="blueprint-mode-tabs" id="stationBlueprintTabs">
                            <button type="button" class="bp-mode-btn active" data-bpmode="dimensional">Corte Dimensional</button>
                            <button type="button" class="bp-mode-btn" data-bpmode="plan">Plano de Estación</button>
                            <button type="button" class="bp-mode-btn" data-bpmode="natm">NATM</button>
                            <button type="button" class="bp-mode-btn" data-bpmode="barcelona">Sol. Barcelona</button>
                            <button type="button" class="bp-mode-btn" data-bpmode="cad">CAD Operativo</button>
                        </div>
                        <div id="stationBlueprintCanvas">
                            ${BlueprintRenderer.renderDimensionalLineArchitectureSvg(st.infrastructure_type || "cut_and_cover", st)}
                        </div>
                    </div>

                    <div class="spec-grid">
                        <div class="spec-item">
                            <span>Tipo de Tramo</span>
                            <strong>${escapeHtml(INFRA_NAMES[st.infrastructure_type] || st.infrastructure_label)}</strong>
                        </div>
                        <div class="spec-item">
                            <span>Estado Operativo</span>
                            <strong>${escapeHtml(STATUS_NAMES[st.operational_status] || st.status_label)}</strong>
                        </div>
                        <div class="spec-item">
                            <span>Andenes y Puertas</span>
                            <strong>${escapeHtml(st.platform_label)} · ${st.has_psd ? "Con PSD/APG" : "Sin PSD"}</strong>
                        </div>
                        <div class="spec-item">
                            <span>Salidas Emergencia</span>
                            <strong>${st.emergency_exits} salidas presurizadas</strong>
                        </div>
                    </div>

                    <div class="spec-item">
                        <span>Ventilación y Control Climático</span>
                        <strong>${escapeHtml(st.ventilation_system)}</strong>
                    </div>
                    <div class="spec-item">
                        <span>Drenaje Pluvial y Accesibilidad Universal</span>
                        <strong>${escapeHtml(st.drainage_and_accessibility)}</strong>
                    </div>
                </div>
            `;

            this.updateStationArrivalsLive(stationId);
            document.getElementById("stationBlueprintTabs")?.addEventListener("click", (ev) => {
                const btn = ev.target.closest(".bp-mode-btn");
                if (!btn) return;
                document.querySelectorAll("#stationBlueprintTabs .bp-mode-btn").forEach(b => b.classList.toggle("active", b === btn));
                const host = document.getElementById("stationBlueprintCanvas");
                if (!host) return;
                const mode = btn.dataset.bpmode;
                if (mode === "plan") {
                    host.innerHTML = BlueprintRenderer.renderTechnicalStationPlanSvg(st);
                } else if (mode === "natm") {
                    host.innerHTML = BlueprintRenderer.renderDimensionalLineArchitectureSvg("natm_austrian", st);
                } else if (mode === "barcelona") {
                    host.innerHTML = BlueprintRenderer.renderDimensionalLineArchitectureSvg("barcelona_solution", st);
                } else if (mode === "cad") {
                    host.innerHTML = blueprintSvg;
                } else {
                    host.innerHTML = BlueprintRenderer.renderDimensionalLineArchitectureSvg(st.infrastructure_type || "cut_and_cover", st);
                }
            });
            animateInspectorCard(contentEl);
        },

        updateStationArrivalsLive(stationId) {
            const board = document.getElementById("liveStationArrivalsBoard");
            const st = NetworkStore.stationsById.get(stationId);
            if (!board || !st) return;

            if (st.operational_status === "closed_permanent") {
                board.innerHTML = `<div style="color:#f87171; padding:4px 0;">Estación clausurada permanentemente por conflicto territorial (sin servicio comercial).</div>`;
                return;
            }
            if (st.operational_status === "construction") {
                board.innerHTML = `<div style="color:#38bdf8; padding:4px 0;">Estación en obra civil y equipamiento electromecánico.</div>`;
                return;
            }

            // Buscar los trenes más cercanos en las líneas que sirven esta estación
            const upcoming = [];
            const servedUpcoming = Array.isArray(st.lines) ? st.lines : [];
            for (const lineCode of servedUpcoming) {
                const ln = NetworkStore.linesByCode.get(lineCode);
                if (!ln) continue;

                const lineTrains = TrainSimulationEngine.trains.filter(t => t.lineCode === lineCode);
                const firstStopName = ln.stops[0]?.station_name || "Terminal A";
                const lastStopName = ln.stops[ln.stops.length - 1]?.station_name || "Terminal B";

                // Calcular ETA realista basado en distancia real sobre vía compilada
                for (const tr of lineTrains) {
                    if (tr.isPremium && !st.is_premium_stop) continue; // Los Premium no paran en estaciones ordinarias
                    const trackEta = TrainSimulationEngine.computeEtaToStation(tr, st.id);
                    if (tr.routeKey && trackEta === null) continue;
                    const etaSec = trackEta !== null
                        ? trackEta
                        : Math.max(8, Math.round((Math.hypot(tr.x - st.x, tr.y - st.y) / Math.max(25, tr.currentSpeedKmh || 45)) * 18));
                    const trStops = (Array.isArray(tr.routeStops) && tr.routeStops.length > 0) ? tr.routeStops : ln.stops;
                    const rFirst = trStops[0]?.station_name || firstStopName;
                    const rLast = trStops[trStops.length - 1]?.station_name || lastStopName;
                    const dest = tr.direction === 1 ? rLast : rFirst;
                    upcoming.push({
                        lineCode: ln.code,
                        color: ln.color,
                        textColor: ln.text_color,
                        trainId: tr.id,
                        dest: tr.isCircular ? (tr.direction === 1 ? "Circuito Horario" : "Circuito Antihorario") : `Dir. ${dest}`,
                        isPremium: tr.isPremium,
                        etaSec
                    });
                }
            }

            upcoming.sort((a, b) => a.etaSec - b.etaSec);
            const topArrivals = upcoming.slice(0, 5);

            if (topArrivals.length === 0) {
                board.innerHTML = `<div>Programando despacho desde terminal...</div>`;
                return;
            }

            board.innerHTML = topArrivals.map(arr => {
                const mins = Math.floor(arr.etaSec / 60);
                const secs = arr.etaSec % 60;
                const timeStr = mins > 0 ? `${mins} min ${secs} s` : `${secs} s (En aproximación)`;
                return `
                    <div class="arrival-row">
                        <div class="arrival-dest">
                            <span class="line-badge-sm" style="background:${arr.color}; color:${arr.textColor};">${escapeHtml(arr.lineCode)}</span>
                            <span>${escapeHtml(arr.dest)}</span>
                            <span class="service-tag ${arr.isPremium ? 'premium' : 'ordinario'}">${arr.isPremium ? 'PREMIUM' : 'ORD'}</span>
                        </div>
                        <span class="arrival-eta">${timeStr}</span>
                    </div>
                `;
            }).join("");
        },

        selectTrain(trainId) {
            const tr = TrainSimulationEngine.trainsById.get(trainId);
            if (!tr) return;

            const prevStationId = NetworkStore.selectedStationId;
            NetworkStore.selectedTrainId = trainId;
            NetworkStore.selectedStationId = null;
            if (prevStationId && SchematicMapEngine.updateStationSelectionUI) {
                SchematicMapEngine.updateStationSelectionUI(prevStationId, null);
            }
            this.switchRightTab("inspector");

            document.getElementById("inspectorEmptyState")?.classList.add("hidden");
            document.getElementById("stationInspectorContent")?.classList.add("hidden");
            const contentEl = document.getElementById("trainInspectorContent");
            if (contentEl) {
                contentEl.classList.remove("hidden");
                this.renderTrainInspector(trainId);
                animateInspectorCard(contentEl);
            }
            this.renderInfraSegmentsEditor(tr.lineCode, tr.branch !== "premium_loop" ? tr.branch : "main");
        },

        renderTrainInspector(trainId) {
            const tr = TrainSimulationEngine.trainsById.get(trainId);
            const contentEl = document.getElementById("trainInspectorContent");
            if (!tr || !contentEl) return;

            const ln = NetworkStore.linesByCode.get(tr.lineCode);
            const currStop = tr.routeStops[tr.currentStopIndex];
            const nextInfo = typeof TrainSimulationEngine.getNextScheduledStopInfo === "function"
                ? TrainSimulationEngine.getNextScheduledStopInfo(tr)
                : null;
            const nextIdx = nextInfo ? nextInfo.stopIdx : TrainSimulationEngine.getNextStopIndex(tr);
            const nextStop = nextInfo?.stop || tr.routeStops[nextIdx];
            const adjNextStop = tr.routeStops[TrainSimulationEngine.getNextStopIndex(tr)];
            const terminalStop = tr.direction === 1
                ? tr.routeStops[tr.routeStops.length - 1]
                : tr.routeStops[0];

            const etaNextSec = nextInfo ? nextInfo.etaSec : Math.max(2, Math.round((1 - tr.segmentProgress) * 28));
            const chainageKm = currStop && adjNextStop
                ? (currStop.chainage_km + (adjNextStop.chainage_km - currStop.chainage_km) * tr.segmentProgress).toFixed(3)
                : "0.000";

            contentEl.innerHTML = `
                <div class="inspector-card">
                    <div class="inspector-header">
                        <div>
                            <span class="section-eyebrow">${tr.networkType === 'bus_articulado' ? 'AUTOBÚS BIARTICULADO EN TIEMPO REAL' : 'CONVOY DE METRO EN TIEMPO REAL'}</span>
                            <h3 class="inspector-title">Unidad ${escapeHtml(tr.id)}</h3>
                            <div style="display:flex; align-items:center; gap:6px; margin-top:4px;">
                                <span class="line-badge-sm" style="background:${tr.color}; color:${tr.textColor};">${escapeHtml(tr.lineCode)}</span>
                                <strong>${escapeHtml(tr.lineName)}</strong>
                            </div>
                        </div>
                        <button type="button" class="btn-secondary btn-xs" id="btnCenterOnTrain" data-train-id="${escapeHtml(tr.id)}">
                            Centrar Mapa
                        </button>
                    </div>

                    <div class="spec-grid tabular">
                        <div class="spec-item">
                            <span>Dirección / Sentido</span>
                            <strong>${tr.isCircular ? (tr.direction === 1 ? 'Circuito Horario' : 'Circuito Antihorario') : 'Hacia ' + escapeHtml(terminalStop?.station_name || '')}</strong>
                        </div>
                        <div class="spec-item">
                            <span>Servicio y Frecuencia</span>
                            <strong>${escapeHtml(tr.serviceType)} (${ln?.frequency_seconds || 180} s)</strong>
                        </div>
                        <div class="spec-item">
                            <span>Próxima Parada</span>
                            <strong>${escapeHtml(nextStop?.station_name || '')} (en ${etaNextSec} s)</strong>
                        </div>
                        <div class="spec-item">
                            <span>Velocidad y Cadenamiento</span>
                            <strong>${tr.currentSpeedKmh} km/h · PK ${chainageKm} km</strong>
                        </div>
                        <div class="spec-item">
                            <span>Clima Cd. Ámbaro y Frenado</span>
                            <strong>${WeatherEngine.current?.condition_label || "Nominal"} · Vel ${Math.round((tr.weatherFactor ?? 1) * 100)}% · Freno ${Math.round((tr.brakingMultiplier ?? 1) * 100)}%</strong>
                        </div>
                        <div class="spec-item">
                            <span>Estado de Marcha</span>
                            <strong>${escapeHtml(tr.status)}</strong>
                        </div>
                        <div class="spec-item">
                            <span>Ocupación a Bordo</span>
                            <strong>${tr.occupancyPct}% (${escapeHtml(ln?.rolling_stock || '')})</strong>
                        </div>
                    </div>

                    <div class="spec-item tabular">
                        <span>${tr.networkType === 'bus_articulado' ? 'Configuración de Prototipo BRT' : 'Geometría del Tramo Actual'}</span>
                        <strong>${tr.networkType === 'bus_articulado'
                            ? 'BRT-27E Biarticulado (Troncal) / BRT-18E (Ramales) · Rmin 12 m · Carga rápida pantógrafo'
                            : `Radio R = ${currStop?.curve_radius_m || 1800} m · Sobreelevación = ${currStop?.superelevation_deg || 0}° · Tangente = ${currStop?.tangent_length_m || 450} m`}</strong>
                    </div>

                    <div class="blueprint-box" style="margin-top:8px;">
                        ${tr.networkType === 'bus_articulado'
                            ? BlueprintRenderer.renderBrtPrototypesComparisonSvg(tr.color)
                            : BlueprintRenderer.renderRedesignedTrainsComparisonSvg()}
                    </div>
                </div>
            `;

            document.getElementById("btnCenterOnTrain")?.addEventListener("click", () => {
                SchematicMapEngine.flyToBox(tr.x - 900, tr.y - 500, 1800, 1000);
            });
        },

        populateEditorSelects() {
            const lineSel = document.getElementById("editLineSelect");
            const alertLineSel = document.getElementById("newAlertLine");
            const curLineCode = lineSel?.value || NetworkStore.activeLineCode || NetworkStore.isolatedLineCode || (NetworkStore.lines[0]?.code || "1");
            if (lineSel && alertLineSel) {
                const opts = NetworkStore.lines.map(
                    l => `<option value="${escapeHtml(l.code)}">${escapeHtml(l.name)}: ${escapeHtml(l.route_title)}</option>`
                ).join("");
                lineSel.innerHTML = opts;
                alertLineSel.innerHTML = opts;
                if (curLineCode) {
                    lineSel.value = curLineCode;
                }
                this.loadLineIntoEditor(curLineCode);
            }

            const stPrimaryLineSel = document.getElementById("editStationPrimaryLine");
            if (stPrimaryLineSel) {
                stPrimaryLineSel.innerHTML = '<option value="">(Sin línea / Independiente)</option>' +
                    NetworkStore.lines.map(
                        l => `<option value="${escapeHtml(l.code)}">Línea ${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
                    ).join("");
            }

            const addRouteStSel = document.getElementById("addRouteStationSelect");
            const stOptionsHtml = NetworkStore.getSortedStations()
                .map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`)
                .join("");
            if (addRouteStSel) {
                addRouteStSel.innerHTML = stOptionsHtml;
            }
            if (NetworkStore.stations[0] && !document.getElementById("editStationId")?.value) {
                this.loadStationIntoEditor(NetworkStore.stations[0].id);
            }
            this.populateInfraEditorLines();
        },

        initInfraSegmentsEditor() {
            const card = document.getElementById("lineInfraSegmentsEditorCard");
            if (!card || card.dataset.bound === "1") return;
            card.dataset.bound = "1";

            document.getElementById("infraSegLineSelect")?.addEventListener("change", (e) => {
                this.renderInfraSegmentsEditor(e.target.value);
            });
            document.getElementById("infraSegBranchSelect")?.addEventListener("change", (e) => {
                const lc = document.getElementById("infraSegLineSelect")?.value;
                this.renderInfraSegmentsEditor(lc, e.target.value);
            });
            document.getElementById("infraSegFromSelect")?.addEventListener("change", () => this.updateInfraRangePreview());
            document.getElementById("infraSegToSelect")?.addEventListener("change", () => this.updateInfraRangePreview());
            document.getElementById("infraSegMethodSelect")?.addEventListener("change", (e) => {
                this.setInfraMethodSelection(e.target.value);
            });
            document.getElementById("infraSegMethodPills")?.addEventListener("click", (ev) => {
                const btn = ev.target.closest(".infra-method-pill");
                if (!btn) return;
                this.setInfraMethodSelection(btn.dataset.method);
            });
            document.getElementById("btnApplyInfraSegmentRange")?.addEventListener("click", () => {
                this.applyInfraSegmentEditorChange({ wholeLine: false });
            });
            document.getElementById("btnApplyInfraWholeLine")?.addEventListener("click", () => {
                this.applyInfraSegmentEditorChange({ wholeLine: true });
            });
            document.getElementById("btnToggleInfraColorQuick")?.addEventListener("click", () => {
                const nextMode = NetworkStore.colorMode === "infra" ? "line" : "infra";
                NetworkStore.colorMode = nextMode;
                document.getElementById("btnColorByInfra")?.classList.toggle("active", nextMode === "infra");
                document.getElementById("btnColorByLine")?.classList.toggle("active", nextMode === "line");
                SchematicMapEngine.renderTracksAndStations();
                showToast(nextMode === "infra" ? "Modo Ingeniería de Tramo activado" : "Modo Color de Línea activado");
            });
            document.getElementById("btnApplyMetroBrtSplit")?.addEventListener("click", () => {
                this.applyMetroBrtSplitRange({ action: "apply" });
            });
            document.getElementById("btnSwapMetroBrtSides")?.addEventListener("click", () => {
                this.applyMetroBrtSplitRange({ action: "swap" });
            });
            document.getElementById("btnClearMetroBrtSplit")?.addEventListener("click", () => {
                this.applyMetroBrtSplitRange({ action: "clear" });
            });
            document.getElementById("infraSegStretchesList")?.addEventListener("click", (ev) => {
                const item = ev.target.closest(".infra-stretch-item");
                if (!item) return;
                const fromSel = document.getElementById("infraSegFromSelect");
                const toSel = document.getElementById("infraSegToSelect");
                if (fromSel && item.dataset.startIdx != null) fromSel.value = item.dataset.startIdx;
                if (toSel && item.dataset.toIdx != null) toSel.value = item.dataset.toIdx;
                if (item.dataset.method) this.setInfraMethodSelection(item.dataset.method);
                this.updateInfraRangePreview();
            });
        },

        setInfraMethodSelection(method) {
            const clean = INFRA_DEFAULT_DEPTHS.hasOwnProperty(method) ? method : "subterraneo";
            const sel = document.getElementById("infraSegMethodSelect");
            if (sel) sel.value = clean;
            document.querySelectorAll("#infraSegMethodPills .infra-method-pill").forEach(btn => {
                btn.classList.toggle("active", btn.dataset.method === clean);
            });
            this.updateInfraRangePreview();
        },

        populateInfraEditorLines() {
            const lineSel = document.getElementById("infraSegLineSelect");
            if (!lineSel) return;
            const prev = lineSel.value;
            const preferred = prev || NetworkStore.isolatedLineCode || NetworkStore.activeLineCode || (NetworkStore.lines[0]?.code || "1");
            lineSel.innerHTML = NetworkStore.lines.map(
                l => `<option value="${escapeHtml(l.code)}">${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
            ).join("");
            if (NetworkStore.linesByCode.has(String(preferred))) {
                lineSel.value = String(preferred);
            }
            this.renderInfraSegmentsEditor(lineSel.value);
        },

        renderInfraSegmentsEditor(preferredLineCode = null, preferredBranch = null) {
            const lineSel = document.getElementById("infraSegLineSelect");
            const branchGroup = document.getElementById("infraSegBranchGroup");
            const branchSel = document.getElementById("infraSegBranchSelect");
            const fromSel = document.getElementById("infraSegFromSelect");
            const toSel = document.getElementById("infraSegToSelect");
            const badge = document.getElementById("infraSegTransitionsBadge");
            const compBar = document.getElementById("infraSegCompositionBar");
            const stretchesList = document.getElementById("infraSegStretchesList");
            if (!lineSel || !fromSel || !toSel) return;

            const lineCode = String(preferredLineCode || lineSel.value || (NetworkStore.lines[0]?.code || "1"));
            const ln = NetworkStore.linesByCode.get(lineCode);
            if (!ln) return;
            if (lineSel.value !== lineCode) lineSel.value = lineCode;

            const branches = new Map();
            for (const sp of (ln.stops || [])) {
                const b = sp.branch || "main";
                if (!branches.has(b)) branches.set(b, []);
                branches.get(b).push(sp);
            }
            const branchNames = Array.from(branches.keys());
            const activeBranch = (preferredBranch && branches.has(preferredBranch))
                ? preferredBranch
                : (branchSel && branches.has(branchSel.value) ? branchSel.value : (branchNames[0] || "main"));

            if (branchSel && branchGroup) {
                branchSel.innerHTML = branchNames.map(b =>
                    `<option value="${escapeHtml(b)}">${b === "main" ? "Troncal principal" : `Ramal ${escapeHtml(b)}`}</option>`
                ).join("");
                branchSel.value = activeBranch;
                branchGroup.classList.toggle("hidden", branchNames.length <= 1);
            }

            const bStops = branches.get(activeBranch) || [];
            const prevFrom = Number(fromSel.value);
            const prevTo = Number(toSel.value);
            const stOpts = bStops.map((sp, idx) => {
                const stObj = NetworkStore.stationsById.get(normStationId(sp.station_id)) || sp;
                return `<option value="${idx}">${idx + 1}. ${escapeHtml(stObj.name || sp.station_name || `#${sp.station_id}`)}</option>`;
            }).join("");
            fromSel.innerHTML = stOpts;
            toSel.innerHTML = stOpts;

            if (bStops.length >= 2) {
                fromSel.value = (Number.isInteger(prevFrom) && prevFrom >= 0 && prevFrom < bStops.length - 1 && preferredLineCode === null)
                    ? String(prevFrom)
                    : "0";
                toSel.value = (Number.isInteger(prevTo) && prevTo > Number(fromSel.value) && prevTo < bStops.length && preferredLineCode === null)
                    ? String(prevTo)
                    : String(bStops.length - 1);
            }

            const transitions = countLineInfraTransitions(ln);
            if (badge) {
                badge.textContent = `Cambios: ${transitions} / ${MAX_INFRA_TRANSITIONS_PER_LINE}`;
                badge.classList.remove("ok", "warn", "exceeded");
                badge.classList.add(transitions > MAX_INFRA_TRANSITIONS_PER_LINE ? "exceeded" : (transitions >= 8 ? "warn" : "ok"));
            }

            const stretches = computeLineInfraStretches(ln, activeBranch);
            const totalSegs = Math.max(1, stretches.reduce((acc, s) => acc + s.segmentCount, 0));
            const shortNames = { superficial: "Superficial", subterraneo: "Subterráneo", tunel_profundo: "Túnel Prof.", elevado: "Elevado" };

            if (compBar) {
                compBar.innerHTML = stretches.map(s => {
                    const pct = (s.segmentCount / totalSegs) * 100;
                    const col = INFRA_COLORS[s.infrastructure] || "#64748b";
                    return `<div class="infra-comp-seg" style="width:${pct.toFixed(2)}%; background:${col};" title="${escapeHtml(shortNames[s.infrastructure] || s.infrastructure)}: ${escapeHtml(s.fromStationName)} → ${escapeHtml(s.toStationName)} (${s.segmentCount} tramos)"></div>`;
                }).join("");
            }

            if (stretchesList) {
                stretchesList.innerHTML = stretches.map(s => {
                    const col = INFRA_COLORS[s.infrastructure] || "#64748b";
                    return `
                        <button type="button" class="infra-stretch-item"
                                data-start-idx="${s.startIndex}" data-to-idx="${s.toIndex}" data-method="${escapeHtml(s.infrastructure)}"
                                title="Clic para cargar este tramo en el selector">
                            <span style="min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                                <strong>${escapeHtml(s.fromStationName)}</strong> → <strong>${escapeHtml(s.toStationName)}</strong>
                                <span style="color:var(--text-muted);">(${s.segmentCount})</span>
                            </span>
                            <span class="infra-stretch-tag" style="background:${col};">${escapeHtml(shortNames[s.infrastructure] || s.infrastructure)}</span>
                        </button>
                    `;
                }).join("");
            }

            this.updateInfraRangePreview();
        },

        updateInfraRangePreview() {
            const lineSel = document.getElementById("infraSegLineSelect");
            const branchSel = document.getElementById("infraSegBranchSelect");
            const fromSel = document.getElementById("infraSegFromSelect");
            const toSel = document.getElementById("infraSegToSelect");
            const methodSel = document.getElementById("infraSegMethodSelect");
            const summaryEl = document.getElementById("infraSegRangeSummary");
            const previewEl = document.getElementById("infraSegPreviewStatus");
            const applyBtn = document.getElementById("btnApplyInfraSegmentRange");
            if (!lineSel || !fromSel || !toSel || !methodSel) return;

            const ln = NetworkStore.linesByCode.get(String(lineSel.value));
            if (!ln) return;
            const branchName = branchSel?.value || "main";
            const bStops = (ln.stops || []).filter(s => (s.branch || "main") === branchName);
            const n = bStops.length;
            if (n < 2) {
                if (summaryEl) summaryEl.textContent = "Esta rama no tiene suficientes paradas.";
                if (applyBtn) applyBtn.disabled = true;
                return;
            }

            const i1 = Number(fromSel.value);
            const i2 = Number(toSel.value);
            const lo = Math.min(i1, i2);
            const hi = Math.max(i1, i2);
            const segCount = hi - lo;
            const stFrom = NetworkStore.stationsById.get(normStationId(bStops[lo]?.station_id)) || bStops[lo];
            const stTo = NetworkStore.stationsById.get(normStationId(bStops[hi]?.station_id)) || bStops[hi];

            if (summaryEl) {
                summaryEl.textContent = segCount > 0
                    ? `Rango: ${stFrom?.name || ""} → ${stTo?.name || ""} (${segCount} tramo${segCount === 1 ? "" : "s"})`
                    : "Selecciona dos estaciones distintas (Inicio ≠ Término).";
            }

            if (segCount <= 0) {
                if (previewEl) {
                    previewEl.classList.add("error");
                    previewEl.textContent = "Elige estaciones distintas para definir al menos 1 tramo.";
                }
                if (applyBtn) applyBtn.disabled = true;
                return;
            }

            const method = methodSel.value || "subterraneo";
            const isCirc = Boolean(ln.is_circular && branchName === "main");
            const limit = isCirc ? n : (n - 1);
            const simInfras = [];
            for (let idx = 0; idx < limit; idx++) {
                simInfras.push((idx >= lo && idx < hi) ? method : (bStops[idx].segment_infrastructure || "subterraneo"));
            }
            const currentTransitions = countLineInfraTransitions(ln);
            const nextTransitions = countLineInfraTransitions(ln, branchName, simInfras);
            const exceeds = nextTransitions > MAX_INFRA_TRANSITIONS_PER_LINE && !(currentTransitions > MAX_INFRA_TRANSITIONS_PER_LINE && nextTransitions <= currentTransitions);

            if (previewEl) {
                previewEl.classList.toggle("error", exceeds);
                previewEl.textContent = exceeds
                    ? `Límite excedido: esta edición generaría ${nextTransitions} cambios (máximo ${MAX_INFRA_TRANSITIONS_PER_LINE} por línea).`
                    : `Vista previa: quedarían ${nextTransitions} / ${MAX_INFRA_TRANSITIONS_PER_LINE} cambios de método en Línea ${ln.code}.`;
            }
            if (applyBtn) applyBtn.disabled = exceeds;
            this.renderMetroBrtSplitControls(ln, branchName, lo, hi);
        },

        renderMetroBrtSplitControls(ln, branchName, lo, hi) {
            const partnerSel = document.getElementById("splitPartnerLineSelect");
            const partnerLabel = document.getElementById("splitPartnerLineLabel");
            const statusEl = document.getElementById("metroBrtSplitStatus");
            const applyBtn = document.getElementById("btnApplyMetroBrtSplit");
            const swapBtn = document.getElementById("btnSwapMetroBrtSides");
            const clearBtn = document.getElementById("btnClearMetroBrtSplit");
            if (!partnerSel || !ln) return;

            const isBrt = ln.network_type === "bus_articulado";
            if (partnerLabel) {
                partnerLabel.textContent = isBrt
                    ? "Línea de Metro acompañante (mitad y mitad)"
                    : "Línea BRT acompañante (mitad y mitad)";
            }
            const candidates = NetworkStore.lines.filter(l => (l.network_type === "bus_articulado") !== isBrt);
            const prevVal = partnerSel.value;
            partnerSel.innerHTML = candidates.map(
                l => `<option value="${escapeHtml(l.code)}">${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
            ).join("");
            if (candidates.some(l => String(l.code) === String(prevVal))) {
                partnerSel.value = prevVal;
            }

            const bStops = (ln.stops || []).filter(s => (s.branch || "main") === branchName);
            const segCount = Math.max(0, hi - lo);
            const hasValidRange = segCount > 0 && candidates.length > 0;
            if (applyBtn) applyBtn.disabled = !hasValidRange;

            const splitMap = ln.custom_geometry?.metro_brt_split_segments || {};
            const sharedMap = SchematicMapEngine._lastSharedEdgeMap || SchematicMapEngine.computeSharedEdgeMap();
            let manualCount = 0;
            let autoCount = 0;
            const partnersFound = new Set();

            for (let idx = lo; idx < hi; idx++) {
                const s1 = bStops[idx];
                const s2 = bStops[idx + 1];
                if (!s1 || !s2) continue;
                const edgeKey = SchematicMapEngine.canonicalEdgeKey(s1.station_id, s2.station_id);
                const specKey = `${branchName}|${edgeKey}`;
                const exp = splitMap[specKey] || splitMap[edgeKey];
                if (exp && exp.partner_line_code) {
                    manualCount += 1;
                    partnersFound.add(String(exp.partner_line_code));
                    if (manualCount === 1 && candidates.some(l => String(l.code) === String(exp.partner_line_code))) {
                        partnerSel.value = String(exp.partner_line_code);
                    }
                }
                const layout = SchematicMapEngine.resolveSharedEdgeLayout(sharedMap, edgeKey, ln, branchName, idx, s1, s2, sanitizeWaypoints(s1.waypoints));
                if (layout && layout.isMetroBrtSplit) {
                    autoCount += 1;
                }
            }

            if (swapBtn) swapBtn.disabled = manualCount === 0;
            if (clearBtn) clearBtn.disabled = manualCount === 0;

            if (statusEl) {
                if (segCount <= 0) {
                    statusEl.textContent = "Selecciona dos estaciones distintas para asignar tramos mitad y mitad.";
                } else if (manualCount > 0 || autoCount > 0) {
                    const parts = [];
                    if (manualCount > 0) parts.push(`${manualCount} tramo(s) mitad y mitad con Línea ${Array.from(partnersFound).join(", ")}`);
                    if (autoCount > 0) parts.push(`${autoCount} compartido(s) automáticamente`);
                    statusEl.textContent = `Activos en rango: ${parts.join(" · ")}.`;
                } else {
                    statusEl.textContent = "Sin tramos compartidos mitad y mitad en este rango.";
                }
            }
        },

        async applyMetroBrtSplitRange({ action = "apply" } = {}) {
            const lineCode = document.getElementById("infraSegLineSelect")?.value;
            const branchName = document.getElementById("infraSegBranchSelect")?.value || "main";
            const i1 = Number(document.getElementById("infraSegFromSelect")?.value);
            const i2 = Number(document.getElementById("infraSegToSelect")?.value);
            const partnerCode = document.getElementById("splitPartnerLineSelect")?.value;
            if (!lineCode) return false;

            const ln = NetworkStore.linesByCode.get(String(lineCode));
            if (!ln) return false;
            const bStops = (ln.stops || []).filter(s => (s.branch || "main") === branchName);
            const lo = Math.min(i1, i2);
            const hi = Math.max(i1, i2);
            if (hi <= lo || hi >= bStops.length) {
                showToast("Selecciona un rango de al menos 1 tramo para editar.");
                return false;
            }
            if (action === "apply" && !partnerCode) {
                showToast("Selecciona una línea acompañante.");
                return false;
            }

            const prevGeom = (ln.custom_geometry && typeof ln.custom_geometry === "object")
                ? JSON.parse(JSON.stringify(ln.custom_geometry))
                : {};
            const splitMap = (prevGeom.metro_brt_split_segments && typeof prevGeom.metro_brt_split_segments === "object")
                ? { ...prevGeom.metro_brt_split_segments }
                : {};

            let touched = 0;
            for (let idx = lo; idx < hi; idx++) {
                const s1 = bStops[idx];
                const s2 = bStops[idx + 1];
                if (!s1 || !s2) continue;
                const edgeKey = SchematicMapEngine.canonicalEdgeKey(s1.station_id, s2.station_id);
                const specKey = `${branchName}|${edgeKey}`;
                if (action === "clear") {
                    if (splitMap[specKey] || splitMap[edgeKey]) {
                        delete splitMap[specKey];
                        delete splitMap[edgeKey];
                        touched += 1;
                    }
                } else if (action === "swap") {
                    const cur = splitMap[specKey] || splitMap[edgeKey];
                    if (cur) {
                        splitMap[specKey] = { ...cur, swap_sides: !cur.swap_sides };
                        delete splitMap[edgeKey];
                        touched += 1;
                    }
                } else {
                    const prev = splitMap[specKey] || splitMap[edgeKey];
                    splitMap[specKey] = {
                        partner_line_code: String(partnerCode),
                        swap_sides: Boolean(prev?.swap_sides)
                    };
                    delete splitMap[edgeKey];
                    touched += 1;
                }
            }

            if (Object.keys(splitMap).length === 0) {
                delete prevGeom.metro_brt_split_segments;
            } else {
                prevGeom.metro_brt_split_segments = splitMap;
            }
            ln.custom_geometry = prevGeom;

            const res = await ApiClient.post(`/api/lines/${encodeURIComponent(ln.code)}/update/`, {
                custom_geometry: prevGeom
            });
            if (!res || res.ok === false) {
                showToast(res?.error || "No se pudo guardar el tramo compartido mitad y mitad.");
                return false;
            }

            SchematicMapEngine.renderTracksAndStations();
            if (NetworkStore.viewMode === "geo" && typeof GeoMapEngine !== "undefined") {
                GeoMapEngine.renderGeoNetwork();
            }
            this.renderMetroBrtSplitControls(ln, branchName, lo, hi);

            if (action === "clear") {
                showToast(`Tramo(s) mitad y mitad eliminados en Línea ${ln.code} (${touched}).`);
            } else if (action === "swap") {
                showToast(`Lados Metro / BRT invertidos en ${touched} tramo(s) de Línea ${ln.code}.`);
            } else {
                showToast(`Tramo compartido mitad y mitad (Línea ${ln.code} + ${partnerCode}) aplicado en ${touched} tramo(s).`);
            }
            return true;
        },

        async applyInfraSegmentEditorChange({ wholeLine = false } = {}) {
            const lineCode = document.getElementById("infraSegLineSelect")?.value;
            const branchName = document.getElementById("infraSegBranchSelect")?.value || "main";
            const fromIdx = Number(document.getElementById("infraSegFromSelect")?.value);
            const toIdx = Number(document.getElementById("infraSegToSelect")?.value);
            const method = document.getElementById("infraSegMethodSelect")?.value || "subterraneo";
            if (!lineCode) return false;

            const payload = wholeLine
                ? { branch: branchName, infrastructure: method, whole_line: true }
                : { branch: branchName, from_index: fromIdx, to_index: toIdx, infrastructure: method };

            const res = await ApiClient.updateLineInfrastructure(lineCode, payload);
            if (!res || res.ok === false) {
                showToast(res?.error || "No se pudo actualizar el método constructivo del tramo.");
                return false;
            }

            SchematicMapEngine.renderTracksAndStations();
            if (NetworkStore.viewMode === "geo" && typeof GeoMapEngine !== "undefined") {
                GeoMapEngine.renderGeoNetwork();
            }
            if (NetworkStore.selectedStationId) {
                const prevId = NetworkStore.selectedStationId;
                const selSt = NetworkStore.stationsById.get(prevId);
                if (selSt && Array.isArray(selSt.lines) && selSt.lines.includes(lineCode)) {
                    this.selectStation(prevId);
                }
            } else {
                this.renderInfraSegmentsEditor(lineCode, branchName);
            }

            showToast(`Tramo de Línea ${lineCode} actualizado a ${INFRA_NAMES[method] || method} (${res.transitions_count ?? 0}/${MAX_INFRA_TRANSITIONS_PER_LINE} cambios).`);
            return true;
        },

        loadLineIntoEditor(lineCode) {
            const ln = NetworkStore.linesByCode.get(String(lineCode));
            if (!ln) return;
            NetworkStore.activeLineCode = String(ln.code);
            const sel = document.getElementById("editLineSelect");
            if (sel && sel.value !== String(ln.code)) sel.value = String(ln.code);

            // Sincronizar barra de herramientas activa y badge de color
            if (typeof VisualEditorTools !== "undefined" && typeof VisualEditorTools.setActiveLine === "function") {
                VisualEditorTools.setActiveLine(String(ln.code));
            }
            const edSel = document.getElementById("edActiveLineSelect");
            if (edSel && edSel.value !== String(ln.code)) edSel.value = String(ln.code);
            const badgeDot = document.getElementById("activeLineBadgeDot");
            if (badgeDot) badgeDot.style.background = ln.color || "#0055A4";

            const newSegLineSel = document.getElementById("newSegmentLineSelect");
            if (newSegLineSel && newSegLineSel.value !== String(ln.code)) {
                newSegLineSel.value = String(ln.code);
            }
            const modalCorrLineSel = document.getElementById("modalCorrLineSelect");
            if (modalCorrLineSel) {
                modalCorrLineSel.value = String(ln.code);
            }
            document.getElementById("editLineName").value = ln.name;
            const normCol = normalizeHexColor(ln.color) || "#0052FF";
            document.getElementById("editLineColor").value = normCol;
            document.getElementById("editLineColorPicker").value = normCol;
            const edToolbarColor = document.getElementById("edActiveLineColorPicker");
            if (edToolbarColor) edToolbarColor.value = normCol;
            this.renderLineColorSwatches(normCol);
            document.getElementById("editLineRoute").value = ln.route_title;
            document.getElementById("editLineNetworkType").value = ln.network_type;
            document.getElementById("editLineStatus").value = ln.status;
            document.getElementById("editLineFreq").value = ln.frequency_seconds;
            document.getElementById("editLinePremFreq").value = ln.premium_frequency_seconds || "";
            document.getElementById("editLineSpeed").value = ln.max_speed_kmh;
            document.getElementById("editLineFirstTrain").value = ln.first_train_time;
            document.getElementById("editLineLastTrain").value = ln.last_train_time;
            document.getElementById("editLineOccupancy").value = ln.current_occupancy_pct;
            document.getElementById("editLineLength").value = ln.length_km;
            document.getElementById("editLineRadius").value = ln.min_curve_radius_m;
            document.getElementById("editLineNote").value = ln.status_note || "";

            const sortedStops = [...(ln.stops || [])].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
            NetworkStore.draftRouteStops = sortedStops.map((s, idx) => {
                const stObj = NetworkStore.stationsById.get(s.station_id);
                const isTerm = Array.isArray(stObj?.terminal_lines) && stObj.terminal_lines.includes(ln.code);
                return {
                    id: s.id,
                    station_id: s.station_id,
                    station_name: s.station_name,
                    sequence: idx,
                    branch: s.branch || "main",
                    segment_infrastructure: s.segment_infrastructure,
                    segment_status: s.segment_status,
                    depth_meters: s.depth_meters,
                    waypoints: Array.isArray(s.waypoints) ? s.waypoints.map(p => [...p]) : [],
                    is_terminal_for_line: isTerm
                };
            });
            this.renderLineRouteEditor();
            this.renderBrtBranchesManager(ln);
        },

        renderBrtBranchesManager(ln) {
            const box = document.getElementById("brtBranchesManagerBox");
            const listEl = document.getElementById("brtBranchesList");
            if (!box || !listEl) return;
            const isBrt = ln && ln.network_type === "bus_articulado";
            box.classList.toggle("hidden", !isBrt);
            if (!isBrt) {
                listEl.innerHTML = "";
                return;
            }
            const cg = ln.custom_geometry || {};
            const meta = cg.brt_branches || {};
            const branches = new Map();
            Object.entries(meta).forEach(([k, v]) => {
                if (k && k !== "main") branches.set(k, v || {});
            });
            (ln.stops || []).forEach(s => {
                if (s.branch && s.branch !== "main" && !branches.has(s.branch)) {
                    branches.set(s.branch, { label: s.branch, direction: "Libre", terminal_station_id: null });
                }
            });
            if (branches.size === 0) {
                listEl.innerHTML = `<div class="form-hint" style="margin:0;">Sin ramales creados aún. Selecciona una estación BRT en el mapa y elige "Fijar Terminal Ramal" o usa "Crear y Trazar Ramal".</div>`;
                return;
            }
            listEl.innerHTML = Array.from(branches.entries()).map(([bCode, info]) => {
                const termSt = info.terminal_station_id ? NetworkStore.stationsById.get(Number(info.terminal_station_id)) : null;
                const stopCount = (ln.stops || []).filter(s => (s.branch || "main") === bCode).length;
                const isActive = NetworkStore.activeLineCode === ln.code && NetworkStore.activeBranchCode === bCode;
                return `
                    <div class="brt-branch-row">
                        <div style="min-width:0;">
                            <div style="font-size:11px; font-weight:700;">
                                ⑂ ${escapeHtml(info.label || bCode)}
                                ${info.direction ? `<span style="color:var(--text-muted); font-weight:500;">(${escapeHtml(info.direction)})</span>` : ""}
                            </div>
                            <div style="font-size:10px; color:var(--text-muted);">
                                ${termSt ? `Term. Ramal: ${escapeHtml(termSt.name)} · ` : ""}${stopCount} paradas
                            </div>
                        </div>
                        <div style="display:flex; gap:4px; align-items:center;">
                            <button type="button" class="btn-secondary btn-xs js-activate-brt-branch ${isActive ? 'active' : ''}"
                                    data-line-code="${escapeHtml(ln.code)}" data-branch-code="${escapeHtml(bCode)}"
                                    data-terminal-id="${info.terminal_station_id || ''}">
                                ${isActive ? "✓ Trazando" : "Trazar"}
                            </button>
                            <button type="button" class="btn-secondary btn-xs js-delete-brt-branch"
                                    data-line-code="${escapeHtml(ln.code)}" data-branch-code="${escapeHtml(bCode)}"
                                    style="color:#ef4444;" title="Eliminar ramal">
                                ✕
                            </button>
                        </div>
                    </div>
                `;
            }).join("");
        },

        setAutoSaveIndicator(elId, state, text) {
            const el = document.getElementById(elId);
            if (!el) return;
            el.classList.remove("saving", "saved", "error");
            if (state) el.classList.add(state);
            el.textContent = text || "";
        },

        async autoSaveLineName(lineCode, newName, newRouteTitle) {
            const cleanName = String(newName || "").trim();
            if (!lineCode || !cleanName) return;
            const ln = NetworkStore.linesByCode.get(String(lineCode));
            if (!ln) return;
            const cleanRoute = String(newRouteTitle !== undefined ? newRouteTitle : (ln.route_title || "")).trim();
            if (cleanName === ln.name && cleanRoute === (ln.route_title || "")) return;

            this.setAutoSaveIndicator("editLineAutoSaveStatus", "saving", "Guardando...");
            const res = await ApiClient.post(`/api/lines/${encodeURIComponent(lineCode)}/update/`, {
                name: cleanName,
                route_title: cleanRoute || ln.route_title
            });
            if (!res.ok) {
                this.setAutoSaveIndicator("editLineAutoSaveStatus", "error", "Error al guardar");
                return;
            }
            ln.name = cleanName;
            if (cleanRoute) ln.route_title = cleanRoute;
            ln.is_custom_modified = true;

            const editSelOpt = document.querySelector(`#editLineSelect option[value="${CSS.escape(lineCode)}"]`);
            if (editSelOpt) editSelOpt.textContent = `${ln.name}: ${ln.route_title}`;
            const edToolbarOpt = document.querySelector(`#edActiveLineSelect option[value="${CSS.escape(lineCode)}"]`);
            if (edToolbarOpt) edToolbarOpt.textContent = `Línea ${ln.code} · ${ln.name}`;

            this.renderLinesDirectory();
            this.setAutoSaveIndicator("editLineAutoSaveStatus", "saved", "✓ Guardado");
        },

        async autoSaveStationName(stationId, rawName, indicatorId = "editStationNameSaveStatus") {
            const stId = Number(stationId);
            const cleanName = String(rawName || "").trim();
            if (!stId || !cleanName) return;
            const st = NetworkStore.stationsById.get(stId);
            if (!st || st.name === cleanName) return;

            this.setAutoSaveIndicator(indicatorId, "saving", "Guardando...");
            const res = await ApiClient.post(`/api/stations/${stId}/update/`, { name: cleanName });
            if (!res.ok) {
                this.setAutoSaveIndicator(indicatorId, "error", "Error");
                return;
            }
            st.name = cleanName;
            st.is_custom_modified = true;
            for (const ln of NetworkStore.lines) {
                for (const s of (ln.stops || [])) {
                    if (Number(s.station_id) === stId) s.station_name = cleanName;
                }
            }
            for (const s of (NetworkStore.draftRouteStops || [])) {
                if (Number(s.station_id) === stId) s.station_name = cleanName;
            }
            const edNameEl = document.getElementById("editStationName");
            if (edNameEl && Number(document.getElementById("editStationId")?.value) === stId && edNameEl.value !== cleanName) {
                edNameEl.value = cleanName;
            }
            const inspNameEl = document.getElementById("inspectorInlineStationName");
            if (inspNameEl && Number(inspNameEl.dataset.stationId) === stId && inspNameEl.value !== cleanName) {
                inspNameEl.value = cleanName;
            }
            const corrNameEl = document.getElementById("corrSelectedStationName");
            if (corrNameEl && NetworkStore.selectedStationId === stId) {
                corrNameEl.textContent = cleanName;
            }
            this.renderLineRouteEditor();
            SchematicMapEngine.renderTracksAndStations();
            if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
            this.setAutoSaveIndicator("editStationNameSaveStatus", "saved", "✓ Autoguardado");
            this.setAutoSaveIndicator("inspectorInlineSaveStatus", "saved", "✓ Autoguardado");
        },

        renderLineRouteEditor() {
            const listEl = document.getElementById("lineRouteStopsList");
            const badgeEl = document.getElementById("routeStopsCountBadge");
            const lineCode = document.getElementById("editLineSelect")?.value || "";
            const ln = NetworkStore.linesByCode.get(lineCode);
            const stops = NetworkStore.draftRouteStops || [];
            if (badgeEl) badgeEl.textContent = `${stops.length} paradas`;
            if (!listEl) return;

            listEl.innerHTML = stops.map((s, idx) => {
                const st = NetworkStore.stationsById.get(s.station_id);
                const name = st ? st.name : (s.station_name || `Estación #${s.station_id}`);
                const branchTag = s.branch && s.branch !== "main" ? ` [${escapeHtml(s.branch)}]` : "";
                const termStyle = s.is_terminal_for_line && ln
                    ? `style="background:${ln.color};color:${getBadgeTextColor(ln.color)};border-color:${ln.color};"`
                    : "";
                return `
                    <div class="route-stop-row" data-stop-idx="${idx}">
                        <span class="tabular" style="color:var(--text-muted); width:22px;">${idx + 1}.</span>
                        <span class="route-stop-name" title="${escapeHtml(name)}">${escapeHtml(name)}${branchTag}</span>
                        <div class="route-stop-actions">
                            <button type="button" class="route-mini-btn term-btn ${s.is_terminal_for_line ? 'active' : ''} js-route-toggle-terminal"
                                    data-idx="${idx}" ${termStyle}
                                    title="Marcar / quitar esta estación como Terminal de ${escapeHtml(ln?.name || 'la línea')} (muestra icono ${escapeHtml(lineCode)})">${escapeHtml(lineCode || "T")}</button>
                            <button type="button" class="route-mini-btn js-route-straighten-seg" data-idx="${idx}" title="Enderezar tramo siguiente a 90° o 180°" ${idx === stops.length - 1 ? "disabled" : ""}>⚡</button>
                            <button type="button" class="route-mini-btn js-route-move-up" data-idx="${idx}" title="Subir parada" ${idx === 0 ? "disabled" : ""}>▲</button>
                            <button type="button" class="route-mini-btn js-route-move-down" data-idx="${idx}" title="Bajar parada" ${idx === stops.length - 1 ? "disabled" : ""}>▼</button>
                            <button type="button" class="route-mini-btn danger js-route-remove" data-idx="${idx}" title="Quitar parada del trayecto">✕</button>
                        </div>
                    </div>
                `;
            }).join("");
        },

        loadStationIntoEditor(stationId) {
            const st = NetworkStore.stationsById.get(Number(stationId));
            if (!st) return;
            const idInput = document.getElementById("editStationId");
            if (idInput) idInput.value = String(st.id);
            document.getElementById("editStationName").value = st.name;

            const stPrimaryLineSel = document.getElementById("editStationPrimaryLine");
            if (stPrimaryLineSel) {
                if (stPrimaryLineSel.children.length <= 1) {
                    stPrimaryLineSel.innerHTML = '<option value="">(Sin línea / Independiente)</option>' +
                        NetworkStore.lines.map(
                            l => `<option value="${escapeHtml(l.code)}">Línea ${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
                        ).join("");
                }
                const firstLine = (Array.isArray(st.lines) && st.lines.length > 0) ? st.lines[0] : "";
                stPrimaryLineSel.value = firstLine;

                if (!stPrimaryLineSel._hasLineColorSync) {
                    stPrimaryLineSel._hasLineColorSync = true;
                    stPrimaryLineSel.addEventListener("change", (e) => {
                        const colorInput = document.getElementById("editStationCustomColor");
                        const colorActive = document.getElementById("editStationCustomColorActive");
                        if (colorInput && (!colorActive || !colorActive.checked)) {
                            const targetLn = NetworkStore.linesByCode.get(e.target.value);
                            if (targetLn) {
                                colorInput.value = targetLn.color;
                            }
                        }
                    });
                }
            }

            const colorInput = document.getElementById("editStationCustomColor");
            const colorActive = document.getElementById("editStationCustomColorActive");
            if (colorInput && colorActive) {
                if (st.custom_color) {
                    colorInput.value = st.custom_color;
                    colorActive.checked = true;
                } else {
                    const firstLineObj = (Array.isArray(st.lines) && st.lines.length > 0) ? NetworkStore.linesByCode.get(st.lines[0]) : null;
                    colorInput.value = firstLineObj ? firstLineObj.color : "#0055A4";
                    colorActive.checked = false;
                }
            }

            document.getElementById("editStationInfra").value = st.infrastructure_type;
            document.getElementById("editStationStatus").value = st.operational_status;
            document.getElementById("editStationX").value = st.x;
            document.getElementById("editStationY").value = st.y;
            document.getElementById("editStationDepth").value = st.depth_meters;
            document.getElementById("editStationPlatform").value = st.platform_type;
            document.getElementById("editStationExits").value = st.emergency_exits;
            document.getElementById("editStationPsd").checked = Boolean(st.has_psd);
            document.getElementById("editStationPremium").checked = Boolean(st.is_premium_stop);
            const termBox = document.getElementById("editStationTerminalsGroup");
            if (termBox) {
                termBox.innerHTML = this.renderTerminalLinesControlHtml(
                    st,
                    "js-editor-toggle-terminal",
                    "js-editor-add-terminal",
                    "js-editor-terminal-select"
                );
            }
            const tagsBox = document.getElementById("editStationTagsGroup");
            if (tagsBox) {
                tagsBox.innerHTML = this.renderTagSelectorButtons(st.icon_tags, "js-editor-toggle-tag");
            }
            this.renderStationLineStatusesEditor(st);
        },

        renderLineColorSwatches(activeColor = "") {
            const container = document.getElementById("editLineColorSwatches");
            if (!container) return;
            const normActive = normalizeHexColor(activeColor);
            container.innerHTML = LINE_COLOR_PRESETS.map(hex => {
                const isActive = normActive === hex;
                return `<button type="button" class="line-color-swatch-btn ${isActive ? "active" : ""}" data-color="${hex}" style="background:${hex};" title="Aplicar color ${hex}"></button>`;
            }).join("");
        },

        renderStationLineStatusesEditor(st) {
            const wrap = document.getElementById("editStationLineStatusesWrap");
            const group = document.getElementById("editStationLineStatusesGroup");
            if (!wrap || !group) return;
            const lines = Array.isArray(st?.lines) ? st.lines : [];
            if (lines.length === 0) {
                wrap.classList.add("hidden");
                group.innerHTML = "";
                return;
            }
            wrap.classList.remove("hidden");
            group.innerHTML = lines.map(code => {
                const ln = NetworkStore.linesByCode.get(code);
                const bg = ln ? ln.color : "#475569";
                const fg = ln ? ln.text_color : "#FFFFFF";
                const curStatus = SchematicMapEngine.getStationLineStatus(st, code);
                return `
                    <div class="line-status-editor-row">
                        <div style="display:flex; align-items:center; gap:6px; min-width:0;">
                            <span class="line-badge-sm" style="background:${bg}; color:${fg};">${escapeHtml(code)}</span>
                            <span style="font-size:11.5px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(ln ? ln.name : `Línea ${code}`)}</span>
                        </div>
                        <select class="form-control js-edit-line-status-select" data-line-code="${escapeHtml(code)}">
                            <option value="operational" ${curStatus === "operational" ? "selected" : ""}>En Operación</option>
                            <option value="construction" ${curStatus === "construction" ? "selected" : ""}>En Construcción</option>
                            <option value="closed_permanent" ${curStatus === "closed_permanent" ? "selected" : ""}>Cerrada Permanentemente</option>
                            <option value="expansion_planned" ${curStatus === "expansion_planned" ? "selected" : ""}>Ampliación Pendiente</option>
                        </select>
                    </div>
                `;
            }).join("");
        },

        async updateLineColor(lineCode, rawHex, options = {}) {
            const { persist = true, silentToast = false } = options;
            const hex = normalizeHexColor(rawHex);
            if (!lineCode || !hex) return false;
            const ln = NetworkStore.linesByCode.get(String(lineCode));
            if (!ln) return false;
            const textColor = getBadgeTextColor(hex, "#FFFFFF");

            ln.color = hex;
            ln.text_color = textColor;
            ln.is_custom_modified = true;

            for (const tr of TrainSimulationEngine.trains) {
                if (tr.lineCode === ln.code) {
                    tr.color = hex;
                    tr.textColor = textColor;
                }
            }
            SchematicMapEngine.buildTrainNodes();

            const curEditLine = document.getElementById("editLineSelect")?.value;
            if (curEditLine === ln.code) {
                const edColor = document.getElementById("editLineColor");
                const edPicker = document.getElementById("editLineColorPicker");
                if (edColor && edColor.value.toUpperCase() !== hex) edColor.value = hex;
                if (edPicker && edPicker.value.toUpperCase() !== hex) edPicker.value = hex;
                this.renderLineColorSwatches(hex);
            }
            if (VisualEditorTools.getActiveLineCode() === ln.code) {
                const dot = document.getElementById("activeLineBadgeDot");
                if (dot) dot.style.background = hex;
                const toolbarPicker = document.getElementById("edActiveLineColorPicker");
                if (toolbarPicker && toolbarPicker.value.toUpperCase() !== hex) toolbarPicker.value = hex;
            }

            this.renderLinesDirectory();
            this.renderMetricsTab();
            this.renderLineRouteEditor();
            SchematicMapEngine.renderTracksAndStations();
            SchematicMapEngine.renderEditHandles();
            if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
            if (NetworkStore.selectedStationId) {
                const selSt = NetworkStore.stationsById.get(NetworkStore.selectedStationId);
                if (selSt && Array.isArray(selSt.lines) && selSt.lines.includes(ln.code)) {
                    this.selectStation(selSt.id);
                }
            }

            if (!persist) return true;

            this.setAutoSaveIndicator("editLineAutoSaveStatus", "saving", "Guardando...");
            const res = await ApiClient.post(`/api/lines/${encodeURIComponent(ln.code)}/update/`, {
                color: hex,
                text_color: textColor
            });
            if (!res.ok) {
                this.setAutoSaveIndicator("editLineAutoSaveStatus", "error", "Error");
                showToast(res.error || `No se pudo guardar el color de Línea ${ln.code}`);
                return false;
            }
            this.setAutoSaveIndicator("editLineAutoSaveStatus", "saved", "✓ Guardado");
            if (!silentToast) {
                const msgMode = res.server ? "" : " (guardado localmente)";
                showToast(`🎨 Color de ${ln.name} actualizado a ${hex}${msgMode}`);
            }
            return true;
        },

        async toggleStationConstruction(stationId) {
            const stId = Number(stationId);
            const st = NetworkStore.stationsById.get(stId);
            if (!st) return;
            const nextStatus = st.operational_status === "construction" ? "operational" : "construction";
            const res = await ApiClient.post(`/api/stations/${stId}/update/`, {
                operational_status: nextStatus
            });
            if (!res.ok) {
                showToast(res.error || "No se pudo cambiar el estado de la estación");
                return;
            }
            await refreshNetworkDataAndRender(true);
            this.selectStation(stId);
            this.loadStationIntoEditor(stId);
            const msgMode = res.server ? "" : " (guardado localmente)";
            showToast(`${nextStatus === "construction" ? "🚧 Estación puesta en construcción" : "✓ Estación reactivada en operación"}: ${st.name}${msgMode}`);
        },

        async toggleStationLineConstruction(stationId, lineCode) {
            const stId = Number(stationId);
            const st = NetworkStore.stationsById.get(stId);
            if (!st || !lineCode) return;
            const curStatus = SchematicMapEngine.getStationLineStatus(st, lineCode);
            const nextStatus = curStatus === "construction" ? "operational" : "construction";
            const nextLineStatuses = { ...(st.line_statuses || {}), [lineCode]: nextStatus };

            const res = await ApiClient.post(`/api/stations/${stId}/update/`, {
                target_line_code: lineCode,
                correspondence_status: nextStatus,
                line_statuses: nextLineStatuses
            });
            if (!res.ok) {
                showToast(res.error || `No se pudo actualizar la correspondencia en Línea ${lineCode}`);
                return;
            }
            await refreshNetworkDataAndRender(true);
            this.selectStation(stId);
            this.loadStationIntoEditor(stId);
            this.populateCorrespondenceSubtab();
            const msgMode = res.server ? "" : " (guardado localmente)";
            showToast(`${nextStatus === "construction" ? "🚧 Correspondencia en construcción" : "✓ Correspondencia operativa"}: ${st.name} (Línea ${lineCode})${msgMode}`);
        },

        async toggleCorridorConstruction(corridorId) {
            const corr = NetworkStore.transferCorridorsById.get(corridorId);
            if (!corr) return;
            const nextStatus = corr.status === "construction" ? "operational" : "construction";
            const res = await ApiClient.updateTransferCorridor({
                corridor_id: corridorId,
                status: nextStatus
            });
            if (!res.ok) {
                showToast(res.error || "No se pudo cambiar el estado del pasillo");
                return;
            }
            corr.status = nextStatus;
            SchematicMapEngine.renderCorridors();
            SchematicMapEngine.renderEditHandles();
            if (NetworkStore.selectedStationId) {
                this.selectStation(NetworkStore.selectedStationId);
            }
            const msgMode = res.server ? "" : " (guardado localmente)";
            showToast(`${nextStatus === "construction" ? "🚧 Pasillo puesto en construcción" : "✓ Pasillo marcado como operativo"}${msgMode}`);
        },

        async autoAlignCorridor(corridorId, mode = "octilinear") {
            const corr = NetworkStore.transferCorridorsById.get(corridorId);
            if (!corr) return;
            const res = await ApiClient.updateTransferCorridor({
                corridor_id: corridorId,
                snap: true,
                snap_mode: mode
            });
            if (!res.ok) {
                showToast(res.error || "No se pudo auto-alinear el pasillo");
                return;
            }
            const updated = res.data?.corridor || res.corridor;
            if (updated) {
                NetworkStore.addTransferCorridor(updated);
            }
            SchematicMapEngine.renderCorridors();
            SchematicMapEngine.renderEditHandles();
            if (NetworkStore.selectedStationId) {
                this.selectStation(NetworkStore.selectedStationId);
            }
            const modeLbl = mode === "orthogonal" ? "90° / 180°" : "0° / 45° / 90°";
            showToast(`⚡ Pasillo auto-alineado (${modeLbl})`);
        },

        async autoAlignAllCorridors(mode = "octilinear") {
            if (!NetworkStore.transferCorridors || NetworkStore.transferCorridors.length === 0) {
                showToast("No hay pasillos de correspondencia para alinear");
                return;
            }
            const res = await ApiClient.updateTransferCorridor({
                align_all: true,
                snap_mode: mode
            });
            if (!res.ok) {
                showToast(res.error || "No se pudieron alinear los pasillos");
                return;
            }
            const list = res.data?.transfer_corridors || res.transfer_corridors;
            if (Array.isArray(list)) {
                for (const c of list) NetworkStore.addTransferCorridor(c);
            }
            SchematicMapEngine.renderCorridors();
            SchematicMapEngine.renderEditHandles();
            if (NetworkStore.selectedStationId) {
                this.selectStation(NetworkStore.selectedStationId);
            }
            const count = res.data?.updated_count ?? res.updated_count ?? NetworkStore.transferCorridors.length;
            showToast(`⚡ ${count} pasillo(s) auto-alineado(s) a 0° / 45° / 90°`);
        },

        isDisconnectingCorr: false,

        async disconnectStationFromLine(stationId, lineCode) {
            if (this.isDisconnectingCorr) return;
            const stId = Number(stationId);
            const st = NetworkStore.stationsById.get(stId);
            const stName = st ? st.name : `Estación ${stId}`;
            if (!confirm(`¿Desconectar la estación "${stName}" de la Línea ${lineCode}?`)) {
                return;
            }

            this.isDisconnectingCorr = true;
            try {
                const res = await ApiClient.post("/api/correspondences/", {
                    action: "remove",
                    station_id: stId,
                    target_line_code: lineCode
                });

                if (!res.ok) {
                    showToast(res.error || `No se pudo desconectar de la Línea ${lineCode}`);
                    return;
                }

                const msgMode = res.server ? "" : " (guardado localmente)";
                showToast(`✓ "${stName}" desconectada de la Línea ${lineCode}${msgMode}`);
                try {
                    await refreshNetworkDataAndRender(true);
                    if (NetworkStore.selectedStationId === stId) {
                        this.selectStation(stId);
                    }
                    this.populateCorrespondenceSubtab();
                } catch (uiErr) {
                    console.error("Error al actualizar UI tras desconectar correspondencia:", uiErr);
                }
            } finally {
                this.isDisconnectingCorr = false;
            }
        },

        async deleteStation(stationId, stationName = "") {
            const stId = Number(stationId);
            const st = NetworkStore.stationsById.get(stId);
            const name = stationName || (st ? st.name : `Estación ${stId}`);
            try {
                const res = await ApiClient.post(`/api/stations/${stId}/delete/`, {});
                if (!res.ok) {
                    showToast(res.error || "No se pudo eliminar la estación");
                    return;
                }
                if (NetworkStore.selectedStationId === stId) {
                    NetworkStore.selectedStationId = null;
                    document.getElementById("stationInspectorContent")?.classList.add("hidden");
                    document.getElementById("inspectorEmptyState")?.classList.remove("hidden");
                }
                HistoryManager.push({
                    type: "station_delete",
                    stationId: stId,
                    stationObj: st ? JSON.parse(JSON.stringify(st)) : null,
                    description: `Eliminar estación "${name}"`
                });
                const msgMode = res.server ? "" : " (guardado localmente)";
                showToast(`🗑️ Estación "${name}" eliminada${msgMode}`);
                await refreshNetworkDataAndRender(true);
            } catch (err) {
                console.error("Error al eliminar estación:", err);
                showToast("Error al eliminar la estación");
            }
        },

        async straightenLineTracks(lineCode) {
            try {
                const res = await ApiClient.post(`/api/lines/${lineCode}/route/`, {
                    clear_all_waypoints: true,
                    straighten_tracks: true,
                    straighten_orthogonal: true
                });
                if (!res.ok) {
                    showToast(res.error || "No se pudo enderezar los trazos");
                    return;
                }
                showToast(`✓ Trazos de Línea ${lineCode} enderezados a 90° / 180°`);
                await refreshNetworkDataAndRender(true);
            } catch (err) {
                showToast("Error de conexión al enderezar trazos");
            }
        },

        async circularizeLine(lineCode) {
            try {
                const res = await ApiClient.circularizeLine(lineCode, {
                    morph_neighbors: true,
                    adapt_branches: true,
                    rectify_interior: true,
                    expand_ring: true
                });
                if (!res.ok) {
                    showToast(res.error || "No se pudo dar forma circular a la línea");
                    return;
                }
                const payload = res.data || res;
                await refreshNetworkDataAndRender(true);
                this.loadLineIntoEditor(lineCode);
                if (NetworkStore.viewMode === "geo" && typeof GeoMapEngine !== "undefined") {
                    GeoMapEngine.renderGeoNetwork();
                }
                const msgMode = res.server ? "" : " (guardado localmente)";
                const branchesNote = payload.adapted_branches_count ? ` y ${payload.adapted_branches_count} ramales adaptados` : "";
                showToast(`⭕ Línea ${lineCode} en círculo perfecto (${payload.stops_count || ""} paradas · interior recto a 0°/45°/90°${branchesNote})${msgMode}`);
            } catch (err) {
                console.error(err);
                showToast("Error al circularizar la línea");
            }
        },

        async autoAlignStation(stationId) {
            const stId = Number(stationId);
            const st = NetworkStore.stationsById.get(stId);
            if (!st) {
                showToast("Estación no encontrada");
                return;
            }

            const [newX, newY] = SchematicMapEngine.getStationAutoAlignedCoords(st, st.x, st.y, null);
            if (newX === st.x && newY === st.y) {
                showToast(`✓ "${st.name}" ya se encuentra perfectamente alineada a 0° / 45° / 90°`);
                return;
            }

            const oldX = st.x;
            const oldY = st.y;
            st.x = newX;
            st.y = newY;
            const lat = Number((19.420000 + ((1860.0 - newY) / 54.0) / 111.195080).toFixed(4));
            const lng = Number((-99.140000 + ((newX - 2120.0) / 54.0) / 104.868820).toFixed(4));
            st.lat = lat;
            st.lng = lng;

            const editX = document.getElementById("editStationX");
            const editY = document.getElementById("editStationY");
            if (editX) editX.value = newX;
            if (editY) editY.value = newY;

            try {
                const res = await ApiClient.post(`/api/stations/${stId}/update/`, {
                    id: stId,
                    name: st.name,
                    x: newX,
                    y: newY,
                    lat,
                    lng,
                    infrastructure_type: st.infrastructure_type,
                    operational_status: st.operational_status,
                    depth_meters: st.depth_meters,
                    platform_type: st.platform_type,
                    platform_count: st.platform_count,
                    has_psd: st.has_psd,
                    is_premium_stop: st.is_premium_stop,
                    icon_tags: st.icon_tags,
                    terminal_lines: st.terminal_lines,
                    lines: st.lines,
                    custom_color: st.custom_color,
                    is_transfer: st.is_transfer
                });

                await refreshNetworkDataAndRender(false);
                this.selectStation(stId);
                this.loadStationIntoEditor(stId);
                const msgMode = res.server ? "" : " (guardado localmente)";
                showToast(`⚡ "${st.name}" auto-alineada a 0° / 45° / 90° [X: ${newX}, Y: ${newY}]${msgMode}`);
            } catch (err) {
                console.error("Error al auto-alinear estación:", err);
                st.x = oldX;
                st.y = oldY;
                SchematicMapEngine.renderTracksAndStations();
                showToast("Error al auto-alinear estación");
            }
        },

        seedInitialTicker() {
            const initialMsgs = [
                ["A", "#00606c", "Circuito Periférico (132,8 km): Sincronizados 16 trenes Ordinarios (150 s) y 8 Expresos Premium (300 s)"],
                ["C", "#ffe712", "Enclavamiento Tlacotepec: Inversión de marcha activa por clausura del tramo Siervo de la Nación - Halcones"],
                ["1", "#fc0203", "Nodo Santa Mónica (1/4/7/15/18): Puertas de andén PSD operando al 100% en triple andén"],
                ["S1", "#ff2301", "Red de Autobuses Articulados: Onda verde prioritaria activa en bifurcación Múzquiz R1/R2"]
            ];
            for (const [code, color, text] of initialMsgs) {
                this.appendTickerEvent(code, color, text);
            }
        },

        appendTickerEvent(lineCode, color, message) {
            const feed = document.getElementById("liveEventTicker");
            if (!feed) return;
            const timeStr = formatSecondsToHHMMSS(NetworkStore.operationalTimeSec);
            const row = document.createElement("div");
            row.className = "event-row";
            row.innerHTML = `
                <span class="event-time">${timeStr}</span>
                <span class="line-badge-sm" style="background:${color}; color:#fff;">${escapeHtml(lineCode)}</span>
                <span>${escapeHtml(message)}</span>
            `;
            feed.prepend(row);
            while (feed.children.length > 25) {
                feed.removeChild(feed.lastChild);
            }
        },

        bindUIEvents() {
            // Pestañas del panel derecho
            document.querySelectorAll(".rtab-btn").forEach(btn => {
                btn.addEventListener("click", () => this.switchRightTab(btn.dataset.rtab));
            });

            // Sub-pestañas del editor de datos
            document.querySelectorAll(".ed-subtab").forEach(btn => {
                btn.addEventListener("click", () => {
                    document.querySelectorAll(".ed-subtab").forEach(b => b.classList.remove("active"));
                    btn.classList.add("active");
                    const tab = btn.dataset.edtab;
                    document.getElementById("formEditLine")?.classList.toggle("hidden", tab !== "line");
                    document.getElementById("formEditStation")?.classList.toggle("hidden", tab !== "station");
                    document.getElementById("formEditCorrespondence")?.classList.toggle("hidden", tab !== "correspondence");
                    document.getElementById("sectionEditCorrespondence")?.classList.toggle("hidden", tab !== "correspondence");
                    if (tab === "correspondence") {
                        this.populateCorrespondenceSubtab();
                    }
                });
            });

            // Alternar Vista Esquemática SVG vs Vista Geográfica Leaflet vs Lámina Técnica Maestra
            const setMainViewMode = (mode) => {
                NetworkStore.viewMode = mode;
                document.getElementById("btnViewSchematic")?.classList.toggle("active", mode === "schematic");
                document.getElementById("btnViewGeo")?.classList.toggle("active", mode === "geo");
                document.getElementById("btnViewTechBoard")?.classList.toggle("active", mode === "techboard");
                document.getElementById("schematicViewport")?.classList.toggle("hidden", mode !== "schematic");
                document.getElementById("geoViewport")?.classList.toggle("hidden", mode !== "geo");
                document.getElementById("techboardViewport")?.classList.toggle("hidden", mode !== "techboard");
                document.getElementById("mapLegend")?.classList.toggle("hidden", mode === "techboard");
                if (mode === "geo") {
                    GeoMapEngine.renderGeoNetwork();
                } else if (mode === "techboard") {
                    TechBoardController.render();
                }
            };

            document.getElementById("btnViewSchematic")?.addEventListener("click", () => setMainViewMode("schematic"));
            document.getElementById("btnViewGeo")?.addEventListener("click", () => setMainViewMode("geo"));
            document.getElementById("btnViewTechBoard")?.addEventListener("click", () => setMainViewMode("techboard"));

            // Modo de color: Color oficial de línea vs Ingeniería de Tramo
            document.getElementById("btnColorByLine")?.addEventListener("click", () => {
                NetworkStore.colorMode = "line";
                document.getElementById("btnColorByLine").classList.add("active");
                document.getElementById("btnColorByInfra").classList.remove("active");
                SchematicMapEngine.renderTracksAndStations();
            });

            document.getElementById("btnColorByInfra")?.addEventListener("click", () => {
                NetworkStore.colorMode = "infra";
                document.getElementById("btnColorByInfra").classList.add("active");
                document.getElementById("btnColorByLine").classList.remove("active");
                SchematicMapEngine.renderTracksAndStations();
            });

            // Modo Edición Cartográfica interactiva (arrastrar trazos, estaciones y polígonos)
            const btnEdit = document.getElementById("btnToggleEditMode");
            btnEdit?.addEventListener("click", () => {
                NetworkStore.editMode = !NetworkStore.editMode;
                btnEdit.setAttribute("aria-pressed", String(NetworkStore.editMode));
                document.getElementById("editModeBanner")?.classList.toggle("hidden", !NetworkStore.editMode);
                document.getElementById("visualEditorToolbar")?.classList.toggle("hidden", !NetworkStore.editMode);
                if (!NetworkStore.editMode) {
                    VisualEditorTools.cancel();
                }
                SchematicMapEngine.renderTracksAndStations();
                SchematicMapEngine.renderEditHandles();
            });

            // Control deslizante en vivo para el grosor de los trazos de las líneas
            document.getElementById("trackWidthRange")?.addEventListener("input", (e) => {
                const val = parseFloat(e.target.value) || 1.0;
                NetworkStore.trackWidthScale = val;
                const badge = document.getElementById("trackWidthScaleVal");
                if (badge) badge.textContent = `${val.toFixed(1)}×`;
                SchematicMapEngine.renderTracksAndStations();
                if (NetworkStore.viewMode === "geo") {
                    GeoMapEngine.renderGeoNetwork();
                }
            });

            // Control deslizante en vivo para ampliar distancias y escalas de las líneas
            document.getElementById("distanceScaleRange")?.addEventListener("input", (e) => {
                const val = parseFloat(e.target.value) || 1.0;
                NetworkStore.setDistanceScale(val);
                const badge = document.getElementById("distanceScaleVal");
                if (badge) badge.textContent = `${val.toFixed(2)}×`;
                SchematicMapEngine.renderTracksAndStations();
                SchematicMapEngine.renderCorridors();
                SchematicMapEngine.renderEditHandles();
                SchematicMapEngine.syncTrainsDOM();
            });

            // Superposición 1:1 del mapa original metro2.png
            const btnPng = document.getElementById("btnTogglePngOverlay");
            btnPng?.addEventListener("click", () => {
                const refLayer = document.getElementById("svgLayerReferenceImage");
                const ctrlBox = document.getElementById("pngOverlayControls");
                const isHidden = refLayer.classList.toggle("hidden");
                ctrlBox?.classList.toggle("hidden", isHidden);
                btnPng.setAttribute("aria-pressed", String(!isHidden));
            });

            document.getElementById("pngOpacityRange")?.addEventListener("input", (e) => {
                const val = e.target.value;
                document.getElementById("svgLayerReferenceImage")?.setAttribute("opacity", val);
                const lbl = document.getElementById("pngOpacityVal");
                if (lbl) lbl.textContent = `${Math.round(val * 100)}%`;
            });

            // Botones de navegación rápida en el mapa
            document.getElementById("btnZoomIn")?.addEventListener("click", () => SchematicMapEngine.zoomBy(0.75));
            document.getElementById("btnZoomOut")?.addEventListener("click", () => SchematicMapEngine.zoomBy(1.33));
            document.getElementById("btnZoomCore")?.addEventListener("click", () => {
                SchematicMapEngine.flyToBox(950, 880, 2340, 1960);
            });
            document.getElementById("btnZoomFull")?.addEventListener("click", () => {
                SchematicMapEngine.flyToBox(80, 150, 4380, 3760);
            });
            document.getElementById("btnZoomLineC")?.addEventListener("click", () => {
                NetworkStore.isolatedLineCode = "C";
                document.getElementById("btnIsolateClear")?.removeAttribute("hidden");
                this.renderLinesDirectory();
                SchematicMapEngine.renderTracksAndStations();
                SchematicMapEngine.flyToBox(120, 920, 1850, 2700);
                showToast("Mostrando Línea C: 21 estaciones operativas (Albufera-Tlacotepec) y 13 cerradas permanentemente");
            });

            const btnLabels = document.getElementById("btnToggleLabels");
            btnLabels?.addEventListener("click", () => {
                NetworkStore.showLabels = !NetworkStore.showLabels;
                btnLabels.setAttribute("aria-pressed", String(NetworkStore.showLabels));
                SchematicMapEngine.renderTracksAndStations();
            });

            // Minimizar / expandir leyenda
            document.getElementById("btnToggleLegend")?.addEventListener("click", (e) => {
                const body = document.getElementById("legendBody");
                const isHidden = body.classList.toggle("hidden");
                e.currentTarget.textContent = isHidden ? "+" : "−";
            });

            // Velocidad de simulación
            document.querySelectorAll(".speed-chip").forEach(btn => {
                btn.addEventListener("click", () => {
                    document.querySelectorAll(".speed-chip").forEach(b => b.classList.remove("active"));
                    btn.classList.add("active");
                    NetworkStore.simSpeedMultiplier = Number(btn.dataset.speed);
                });
            });

            // Tema visual Oscuro / Claro persistente con transición suave y sincronización geográfica
            document.getElementById("btnThemeToggle")?.addEventListener("click", () => {
                ThemeManager.toggle();
            });

            // Filtro por Tipología de Red (Todos / Metro / Red de Autobuses Articulados)
            document.querySelectorAll(".typo-pill").forEach(btn => {
                btn.addEventListener("click", () => {
                    document.querySelectorAll(".typo-pill").forEach(b => b.classList.remove("active"));
                    btn.classList.add("active");
                    NetworkStore.networkFilter = btn.dataset.netfilter;
                    this.renderLinesDirectory();
                    SchematicMapEngine.renderTracksAndStations();
                    if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                });
            });

            // Filtro por Tipo de Infraestructura o Estado
            document.querySelectorAll("#infraFilterChips .filter-chip").forEach(chip => {
                chip.addEventListener("click", () => {
                    document.querySelectorAll("#infraFilterChips .filter-chip").forEach(c => c.classList.remove("active"));
                    chip.classList.add("active");
                    NetworkStore.infraFilter = chip.dataset.infra;
                    SchematicMapEngine.renderTracksAndStations();
                });
            });

            // Clic y selector de color en tarjeta de línea en el directorio izquierdo
            const linesDirList = document.getElementById("linesDirectoryList");
            linesDirList?.addEventListener("click", (e) => {
                if (e.target.closest(".line-color-quick-picker")) {
                    e.stopPropagation();
                    return;
                }
                const visBtn = e.target.closest(".line-vis-btn");
                if (visBtn) {
                    e.stopPropagation();
                    const code = visBtn.dataset.lineCode;
                    NetworkStore.toggleLineVisibility(code);
                    this.renderLinesDirectory();
                    SchematicMapEngine.renderTracksAndStations();
                    SchematicMapEngine.renderCorridors();
                    if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                    const isNowHidden = NetworkStore.isLineHidden(code);
                    showToast(isNowHidden ? `Línea ${code} ocultada del mapa` : `Línea ${code} visible`);
                    return;
                }
                const card = e.target.closest(".line-card");
                if (!card) return;
                const code = card.dataset.lineCode;
                if (NetworkStore.isolatedLineCode === code) {
                    NetworkStore.isolatedLineCode = null;
                    document.getElementById("btnIsolateClear")?.setAttribute("hidden", "true");
                } else {
                    NetworkStore.isolatedLineCode = code;
                    document.getElementById("btnIsolateClear")?.removeAttribute("hidden");
                }
                this.loadLineIntoEditor(code);
                this.renderLinesDirectory();
                SchematicMapEngine.renderTracksAndStations();
                if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
            });

            linesDirList?.addEventListener("input", (e) => {
                const picker = e.target.closest(".line-color-quick-picker");
                if (!picker) return;
                e.stopPropagation();
                this.updateLineColor(picker.dataset.lineCode, picker.value, { persist: false });
            });

            linesDirList?.addEventListener("change", async (e) => {
                const picker = e.target.closest(".line-color-quick-picker");
                if (!picker) return;
                e.stopPropagation();
                await this.updateLineColor(picker.dataset.lineCode, picker.value, { persist: true });
            });

            const clearIsolation = () => {
                NetworkStore.isolatedLineCode = null;
                NetworkStore.networkFilter = "all";
                NetworkStore.infraFilter = "all";
                document.getElementById("btnIsolateClear")?.setAttribute("hidden", "true");
                document.querySelectorAll(".typo-pill").forEach(b => b.classList.toggle("active", b.dataset.netfilter === "all"));
                document.querySelectorAll("#infraFilterChips .filter-chip").forEach(c => c.classList.toggle("active", c.dataset.infra === "all"));
                this.renderLinesDirectory();
                SchematicMapEngine.renderTracksAndStations();
            };

            document.getElementById("btnIsolateClear")?.addEventListener("click", clearIsolation);
            document.getElementById("btnShowAllLines")?.addEventListener("click", clearIsolation);

            // Buscador global de estaciones y líneas (con atajo de teclado /)
            const searchInput = document.getElementById("globalSearchInput");
            const dropdown = document.getElementById("searchResultsDropdown");

            searchInput?.addEventListener("input", () => {
                const q = searchInput.value.trim().toLowerCase();
                if (!q) {
                    dropdown.classList.add("hidden");
                    return;
                }
                const matchedLines = NetworkStore.lines.filter(
                    l => l.code.toLowerCase().includes(q) || l.name.toLowerCase().includes(q) || l.route_title.toLowerCase().includes(q)
                ).slice(0, 4);
                const matchedStations = NetworkStore.stations.filter(
                    s => s.name.toLowerCase().includes(q)
                ).slice(0, 10);

                let html = "";
                for (const l of matchedLines) {
                    html += `
                        <div class="search-result-item" data-type="line" data-code="${escapeHtml(l.code)}">
                            <div>
                                <span class="line-badge-sm" style="background:${l.color}; color:${l.text_color};">${escapeHtml(l.code)}</span>
                                <strong style="margin-left:6px;">${escapeHtml(l.route_title)}</strong>
                            </div>
                            <span style="font-size:10.5px; color:var(--text-muted);">${l.declared_stations_count} est.</span>
                        </div>
                    `;
                }
                for (const s of matchedStations) {
                    html += `
                        <div class="search-result-item" data-type="station" data-id="${s.id}">
                            <strong>${escapeHtml(s.name)}</strong>
                            <span style="font-size:10.5px; color:var(--text-secondary);">Líneas: ${escapeHtml(s.lines.join("/"))}</span>
                        </div>
                    `;
                }
                dropdown.innerHTML = html || `<div class="search-result-item">Sin coincidencias para "${escapeHtml(q)}"</div>`;
                dropdown.classList.remove("hidden");
            });

            dropdown?.addEventListener("click", (e) => {
                const item = e.target.closest(".search-result-item");
                if (!item) return;
                dropdown.classList.add("hidden");
                searchInput.value = "";
                if (item.dataset.type === "station") {
                    const stId = Number(item.dataset.id);
                    const st = NetworkStore.stationsById.get(stId);
                    if (st) {
                        SchematicMapEngine.flyToBox(st.x - 850, st.y - 500, 1700, 1000);
                        this.selectStation(stId);
                    }
                } else if (item.dataset.type === "line") {
                    const code = item.dataset.code;
                    NetworkStore.isolatedLineCode = code;
                    document.getElementById("btnIsolateClear")?.removeAttribute("hidden");
                    this.loadLineIntoEditor(code);
                    this.renderLinesDirectory();
                    SchematicMapEngine.renderTracksAndStations();
                }
            });

            // Botones rápidos del estado vacío del inspector
            document.querySelectorAll(".js-quick-station").forEach(btn => {
                btn.addEventListener("click", () => {
                    const name = btn.dataset.stname.toLowerCase();
                    const st = NetworkStore.stations.find(s => s.name.toLowerCase().includes(name));
                    if (st) {
                        SchematicMapEngine.flyToBox(st.x - 850, st.y - 500, 1700, 1000);
                        this.selectStation(st.id);
                    }
                });
            });

            // Delegación en el panel derecho (aislar línea o saltar al editor desde el inspector/métricas)
            document.getElementById("sidebarRight")?.addEventListener("click", async (e) => {
                const isoBtn = e.target.closest(".js-isolate-line");
                if (isoBtn) {
                    NetworkStore.isolatedLineCode = isoBtn.dataset.lineCode;
                    document.getElementById("btnIsolateClear")?.removeAttribute("hidden");
                    this.renderLinesDirectory();
                    SchematicMapEngine.renderTracksAndStations();
                    return;
                }

                const addCorrFromStation = e.target.closest(".js-add-corridor-from-station");
                if (addCorrFromStation) {
                    const stId = Number(addCorrFromStation.dataset.stationId);
                    if (stId) {
                        VisualEditorTools.setTool("add_corridor");
                        VisualEditorTools.handleStationClickForCorridor(stId);
                    }
                    return;
                }

                const delCorrBtn = e.target.closest(".js-delete-corridor-btn");
                if (delCorrBtn) {
                    const corrId = delCorrBtn.dataset.corridorId;
                    if (corrId && confirm("¿Deseas eliminar este pasillo de correspondencia?")) {
                        await ApiClient.deleteTransferCorridor(corrId);
                        NetworkStore.removeTransferCorridor(corrId);
                        SchematicMapEngine.renderCorridors();
                        SchematicMapEngine.renderEditHandles();
                        if (NetworkStore.selectedStationId) {
                            this.selectStation(NetworkStore.selectedStationId);
                        }
                        showToast("Pasillo de correspondencia eliminado");
                    }
                    return;
                }

                const toggleStConstBtn = e.target.closest(".js-toggle-station-construction");
                if (toggleStConstBtn) {
                    const stId = Number(toggleStConstBtn.dataset.stationId);
                    if (stId) await this.toggleStationConstruction(stId);
                    return;
                }

                const toggleCorrLineConstBtn = e.target.closest(".js-toggle-corr-line-construction");
                if (toggleCorrLineConstBtn) {
                    const stId = Number(toggleCorrLineConstBtn.dataset.stationId);
                    const lCode = toggleCorrLineConstBtn.dataset.lineCode;
                    if (stId && lCode) await this.toggleStationLineConstruction(stId, lCode);
                    return;
                }

                const snapCorrBtn = e.target.closest(".js-snap-corridor-btn");
                if (snapCorrBtn) {
                    const corrId = snapCorrBtn.dataset.corridorId;
                    if (corrId) await this.autoAlignCorridor(corrId, "octilinear");
                    return;
                }

                const toggleCorrConstBtn = e.target.closest(".js-toggle-corridor-construction-btn");
                if (toggleCorrConstBtn) {
                    const corrId = toggleCorrConstBtn.dataset.corridorId;
                    if (corrId) await this.toggleCorridorConstruction(corrId);
                    return;
                }

                const dispatchLineBtn = e.target.closest(".js-dispatch-line-trains, .js-dispatch-from-alert");
                if (dispatchLineBtn) {
                    e.stopPropagation();
                    const lCode = dispatchLineBtn.dataset.lineCode;
                    const extraCnt = Number(dispatchLineBtn.dataset.extraTrains || 2);
                    const stId = dispatchLineBtn.dataset.stationId ? Number(dispatchLineBtn.dataset.stationId) : null;
                    if (lCode && typeof DemandAndDispatchEngine !== "undefined") {
                        await DemandAndDispatchEngine.dispatchForLine(lCode, extraCnt, stId);
                    }
                    return;
                }

                const recallLineBtn = e.target.closest(".js-recall-line-trains");
                if (recallLineBtn) {
                    e.stopPropagation();
                    const lCode = recallLineBtn.dataset.lineCode;
                    if (lCode && typeof DemandAndDispatchEngine !== "undefined") {
                        DemandAndDispatchEngine.recallForLine(lCode);
                    }
                    return;
                }

                const openStEdit = e.target.closest(".js-open-station-editor");
                if (openStEdit) {
                    const stId = Number(openStEdit.dataset.stationId);
                    this.switchRightTab("editor");
                    document.querySelector('.ed-subtab[data-edtab="station"]')?.click();
                    this.loadStationIntoEditor(stId);
                    return;
                }

                const autoAlignBtn = e.target.closest(".js-auto-align-station-btn");
                if (autoAlignBtn) {
                    const stId = Number(autoAlignBtn.dataset.stationId);
                    if (stId) {
                        await this.autoAlignStation(stId);
                    }
                    return;
                }

                const quickAddCorr = e.target.closest(".js-quick-add-corr");
                if (quickAddCorr) {
                    const stId = Number(quickAddCorr.dataset.stationId);
                    VisualEditorTools.openCorrespondenceModal(stId);
                    return;
                }

                const disconnectBtn = e.target.closest(".js-disconnect-line-btn");
                if (disconnectBtn) {
                    const stId = Number(disconnectBtn.dataset.stationId);
                    const lineCode = disconnectBtn.dataset.lineCode;
                    if (stId && lineCode) {
                        this.disconnectStationFromLine(stId, lineCode);
                    }
                    return;
                }

                const connFromBtn = e.target.closest(".js-connect-from-station");
                if (connFromBtn) {
                    const stId = Number(connFromBtn.dataset.stationId);
                    if (stId) {
                        VisualEditorTools.setTool("connect_segment");
                        VisualEditorTools.handleStationClickForSegment(stId);
                    }
                    return;
                }

                const deleteStBtn = e.target.closest(".js-delete-station-btn");
                if (deleteStBtn) {
                    const stId = Number(deleteStBtn.dataset.stationId);
                    if (stId) {
                        this.deleteStation(stId);
                    }
                    return;
                }

                const jumpLineEdit = e.target.closest(".js-jump-edit-line");
                if (jumpLineEdit) {
                    this.switchRightTab("editor");
                    document.querySelector('.ed-subtab[data-edtab="line"]')?.click();
                    this.loadLineIntoEditor(jumpLineEdit.dataset.lineCode);
                    return;
                }

                const toggleAlertBtn = e.target.closest(".js-toggle-alert");
                if (toggleAlertBtn) {
                    const alertId = toggleAlertBtn.dataset.alertId;
                    if (/^(rt-|weather-|local-)/.test(String(alertId))) {
                        ApiClient.applyLocalMutation(`/api/alerts/${alertId}/toggle/`, {}, false);
                        ControlCenterUI.renderAlertsPanel();
                        RealtimeAlertEngine.renderMapBeacons();
                    } else {
                        await ApiClient.post(`/api/alerts/${alertId}/toggle/`, {});
                        await refreshNetworkDataAndRender();
                        const reloaded = NetworkStore.alerts.find(a => String(a.id) === String(alertId));
                        if (reloaded && reloaded.is_active) {
                            reloaded.createdAtMs = Date.now();
                            reloaded.ttlSec = RealtimeAlertEngine.getDefaultTtlSeconds(reloaded);
                            ControlCenterUI.renderAlertsPanel();
                        }
                        RealtimeAlertEngine.recomputeLineSpeedFactors();
                        RealtimeAlertEngine.renderMapBeacons();
                    }
                    showToast("Estado de alerta actualizado en PCCO");
                    return;
                }

                // Alternar con 1 clic cualquiera de los 6 tags con icono directamente en el Inspector de Estación
                const inspTagBtn = e.target.closest(".js-inspector-toggle-tag");
                if (inspTagBtn) {
                    const tagId = inspTagBtn.dataset.tagId;
                    const stId = Number(inspTagBtn.closest(".tag-toggle-grid")?.dataset.stationId || NetworkStore.selectedStationId);
                    const st = NetworkStore.stationsById.get(stId);
                    if (st && tagId) {
                        const current = Array.isArray(st.icon_tags) ? [...st.icon_tags] : [];
                        const idx = current.indexOf(tagId);
                        if (idx >= 0) current.splice(idx, 1);
                        else current.push(tagId);
                        st.icon_tags = current;
                        inspTagBtn.classList.toggle("active", idx < 0);
                        inspTagBtn.setAttribute("aria-pressed", String(idx < 0));
                        SchematicMapEngine.renderTracksAndStations();
                        if (Number(document.getElementById("editStationId")?.value) === st.id || NetworkStore.selectedStationId === st.id) {
                            this.loadStationIntoEditor(st.id);
                        }
                        await ApiClient.post(`/api/stations/${st.id}/update/`, { icon_tags: st.icon_tags });
                        const tagDef = STATION_ICON_TAGS_MAP.get(tagId);
                        showToast(`${idx < 0 ? "Agregado" : "Quitado"} tag "${tagDef?.label || tagId}" en ${st.name}`);
                    }
                    return;
                }

                // Alternar botones de tags dentro del formulario Editor de Estación
                const edTagBtn = e.target.closest(".js-editor-toggle-tag");
                if (edTagBtn) {
                    const isNowActive = !edTagBtn.classList.contains("active");
                    edTagBtn.classList.toggle("active", isNowActive);
                    edTagBtn.setAttribute("aria-pressed", String(isNowActive));
                    return;
                }

                // Alternar con 1 clic si esta estación es Terminal de una línea directamente desde el Inspector
                const inspTermBtn = e.target.closest(".js-inspector-toggle-terminal");
                if (inspTermBtn) {
                    const code = inspTermBtn.dataset.lineCode;
                    const stId = Number(inspTermBtn.closest(".terminal-lines-editor")?.dataset.stationId || NetworkStore.selectedStationId);
                    const st = NetworkStore.stationsById.get(stId);
                    if (st && code) {
                        const list = Array.isArray(st.terminal_lines) ? [...st.terminal_lines] : [];
                        const i = list.indexOf(code);
                        if (i >= 0) list.splice(i, 1);
                        else list.push(code);
                        st.terminal_lines = list;
                        st.is_terminal = list.length > 0;
                        await ApiClient.post(`/api/stations/${st.id}/update/`, { terminal_lines: st.terminal_lines });
                        SchematicMapEngine.renderTracksAndStations();
                        if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                        this.selectStation(st.id);
                        if (Number(document.getElementById("editStationId")?.value) === st.id || NetworkStore.selectedStationId === st.id) {
                            this.loadStationIntoEditor(st.id);
                        }
                        if (document.getElementById("editLineSelect")?.value === code) {
                            this.loadLineIntoEditor(code);
                        }
                        showToast(`${i < 0 ? "Asignada" : "Quitada"} terminal de Línea ${code} en ${st.name}`);
                    }
                    return;
                }

                // Asignar cualquier otra línea como terminal en esta estación desde el desplegable del Inspector
                const inspAddTermBtn = e.target.closest(".js-inspector-add-terminal");
                if (inspAddTermBtn) {
                    const box = inspAddTermBtn.closest(".terminal-lines-editor");
                    const sel = box?.querySelector(".js-inspector-terminal-select");
                    const code = sel?.value;
                    const stId = Number(box?.dataset.stationId || NetworkStore.selectedStationId);
                    const st = NetworkStore.stationsById.get(stId);
                    if (st && code) {
                        const list = Array.isArray(st.terminal_lines) ? [...st.terminal_lines] : [];
                        if (!list.includes(code)) list.push(code);
                        st.terminal_lines = list;
                        st.is_terminal = true;
                        await ApiClient.post(`/api/stations/${st.id}/update/`, { terminal_lines: st.terminal_lines });
                        SchematicMapEngine.renderTracksAndStations();
                        if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                        this.selectStation(st.id);
                        if (Number(document.getElementById("editStationId")?.value) === st.id || NetworkStore.selectedStationId === st.id) {
                            this.loadStationIntoEditor(st.id);
                        }
                        if (document.getElementById("editLineSelect")?.value === code) {
                            this.loadLineIntoEditor(code);
                        }
                        showToast(`${st.name} asignada como terminal de Línea ${code}`);
                    }
                    return;
                }

                // Controles de terminal dentro de Editor de Datos -> Editar Estación
                const edTermBtn = e.target.closest(".js-editor-toggle-terminal");
                if (edTermBtn) {
                    const isNowOn = !edTermBtn.classList.contains("active");
                    edTermBtn.classList.toggle("active", isNowOn);
                    edTermBtn.setAttribute("aria-pressed", String(isNowOn));
                    const labelSpan = edTermBtn.querySelector("span:last-child");
                    if (labelSpan) labelSpan.textContent = isNowOn ? "Terminal ✓" : "Marcar Terminal";
                    return;
                }

                const edAddTermBtn = e.target.closest(".js-editor-add-terminal");
                if (edAddTermBtn) {
                    const box = edAddTermBtn.closest(".terminal-lines-editor");
                    const sel = box?.querySelector(".js-editor-terminal-select");
                    const code = sel?.value;
                    if (box && code) {
                        let existingChip = box.querySelector(`.js-editor-toggle-terminal[data-line-code="${CSS.escape(code)}"]`);
                        if (existingChip) {
                            existingChip.classList.add("active");
                            existingChip.setAttribute("aria-pressed", "true");
                            const lbl = existingChip.querySelector("span:last-child");
                            if (lbl) lbl.textContent = "Terminal ✓";
                        } else {
                            const ln = NetworkStore.linesByCode.get(code);
                            const bg = ln ? ln.color : "#475569";
                            const fg = getBadgeTextColor(bg, "#FFFFFF");
                            const row = box.querySelector(".terminal-badges-active-row");
                            if (row) {
                                const emptyHint = row.querySelector("span:only-child");
                                if (emptyHint && !emptyHint.classList.contains("terminal-num-dot")) emptyHint.remove();
                                const btn = document.createElement("button");
                                btn.type = "button";
                                btn.className = "terminal-line-chip active js-editor-toggle-terminal";
                                btn.dataset.lineCode = code;
                                btn.setAttribute("aria-pressed", "true");
                                btn.innerHTML = `<span class="terminal-num-dot" style="background:${bg}; color:${fg};">${escapeHtml(code)}</span><span>Terminal ✓</span>`;
                                row.appendChild(btn);
                            }
                        }
                        sel.value = "";
                    }
                    return;
                }

                // Controles exclusivos BRT: fijar/quitar terminal ramal
                const toggleBrtTermBtn = e.target.closest(".js-toggle-brt-branch-term");
                if (toggleBrtTermBtn) {
                    const stId = Number(toggleBrtTermBtn.dataset.stationId || NetworkStore.selectedStationId);
                    const lineCode = toggleBrtTermBtn.dataset.lineCode;
                    const res = await ApiClient.post("/api/brt/branches/create/", {
                        action: "toggle_branch_terminal",
                        line_code: lineCode,
                        station_id: stId
                    });
                    if (!res.ok) {
                        showToast(res.error || "Solo disponible en sistemas BRT (bus articulado)");
                        return;
                    }
                    await refreshNetworkDataAndRender(false);
                    this.selectStation(stId);
                    if (document.getElementById("editLineSelect")?.value === lineCode) {
                        this.loadLineIntoEditor(lineCode);
                    }
                    const isActive = Boolean(res.is_branch_terminal);
                    showToast(`${isActive ? "⑂ Fijada" : "Quitada"} Terminal Ramal en Línea ${lineCode} (BRT)`);
                    return;
                }

                // Crear un nuevo ramal direccional BRT y comenzar a trazarlo desde la estación
                const createBrtBranchBtn = e.target.closest(".js-create-brt-branch");
                if (createBrtBranchBtn) {
                    const stId = Number(createBrtBranchBtn.dataset.stationId || NetworkStore.selectedStationId);
                    const lineCode = document.getElementById("brtBranchLineSel")?.value;
                    const direction = document.getElementById("brtBranchDirSel")?.value || "Norte";
                    const customLabel = document.getElementById("brtBranchCustomLabel")?.value?.trim() || "";
                    if (!lineCode || !stId) return;
                    const res = await ApiClient.post("/api/brt/branches/create/", {
                        action: "create_branch",
                        line_code: lineCode,
                        hub_station_id: stId,
                        terminal_station_id: stId,
                        direction,
                        label: customLabel || `Ramal ${direction}`
                    });
                    if (!res.ok) {
                        showToast(res.error || "No se pudo crear el ramal BRT");
                        return;
                    }
                    const newBranchCode = res.branch_code || res.data?.branch_code || res.branch?.code || res.data?.branch?.code || (typeof res.branch === "string" ? res.branch : null);
                    await refreshNetworkDataAndRender(false);
                    if (newBranchCode) {
                        VisualEditorTools.setActiveLine(lineCode);
                        VisualEditorTools.setActiveBranch(newBranchCode);
                        VisualEditorTools.setTool("connect_segment");
                        VisualEditorTools.handleStationClickForSegment(stId);
                    }
                    this.selectStation(stId);
                    if (document.getElementById("editLineSelect")?.value === lineCode) {
                        this.loadLineIntoEditor(lineCode);
                    }
                    showToast(`⑂ ${customLabel || `Ramal ${direction}`} creado en Línea ${lineCode}. Haz clic en el mapa en cualquier dirección para extenderlo.`);
                    return;
                }

                // Activar trazado de un ramal BRT existente desde el Editor de Línea
                const actBrtBtn = e.target.closest(".js-activate-brt-branch");
                if (actBrtBtn) {
                    const lineCode = actBrtBtn.dataset.lineCode;
                    const branchCode = actBrtBtn.dataset.branchCode;
                    const termId = Number(actBrtBtn.dataset.terminalId);
                    VisualEditorTools.setActiveLine(lineCode);
                    VisualEditorTools.setActiveBranch(branchCode);
                    VisualEditorTools.setTool("connect_segment");
                    if (termId && NetworkStore.stationsById.has(termId)) {
                        VisualEditorTools.handleStationClickForSegment(termId);
                    }
                    this.renderBrtBranchesManager(NetworkStore.linesByCode.get(lineCode));
                    showToast(`⑂ Trazando en ramal ${branchCode} de Línea ${lineCode}. Haz clic para extender hacia cualquier dirección.`);
                    return;
                }

                // Eliminar un ramal BRT desde el Editor de Línea
                const delBrtBtn = e.target.closest(".js-delete-brt-branch");
                if (delBrtBtn) {
                    const lineCode = delBrtBtn.dataset.lineCode;
                    const branchCode = delBrtBtn.dataset.branchCode;
                    const res = await ApiClient.post("/api/brt/branches/create/", {
                        action: "delete_branch",
                        line_code: lineCode,
                        branch: branchCode
                    });
                    if (!res.ok) {
                        showToast(res.error || "No se pudo eliminar el ramal");
                        return;
                    }
                    if (NetworkStore.activeBranchCode === branchCode) {
                        VisualEditorTools.setActiveBranch("main");
                    }
                    await refreshNetworkDataAndRender(false);
                    this.loadLineIntoEditor(lineCode);
                    showToast(`✓ Ramal eliminado de Línea ${lineCode}`);
                    return;
                }
            });

            // Autoguardado inline del nombre de estación en el Inspector
            let inspectorNameTimer = null;
            const sidebarRightEl = document.getElementById("sidebarRight");
            sidebarRightEl?.addEventListener("input", (e) => {
                const inp = e.target.closest("#inspectorInlineStationName");
                if (!inp) return;
                const stId = Number(inp.dataset.stationId);
                this.setAutoSaveIndicator("inspectorInlineSaveStatus", "saving", "Escribiendo...");
                clearTimeout(inspectorNameTimer);
                inspectorNameTimer = setTimeout(() => {
                    this.autoSaveStationName(stId, inp.value, "inspectorInlineSaveStatus");
                }, 550);
            });
            sidebarRightEl?.addEventListener("focusout", (e) => {
                const inp = e.target.closest("#inspectorInlineStationName");
                if (!inp) return;
                clearTimeout(inspectorNameTimer);
                this.autoSaveStationName(Number(inp.dataset.stationId), inp.value, "inspectorInlineSaveStatus");
            });
            sidebarRightEl?.addEventListener("keydown", (e) => {
                const inp = e.target.closest("#inspectorInlineStationName");
                if (inp && e.key === "Enter") {
                    e.preventDefault();
                    clearTimeout(inspectorNameTimer);
                    this.autoSaveStationName(Number(inp.dataset.stationId), inp.value, "inspectorInlineSaveStatus");
                    inp.blur();
                }
            });

            // Simular Incidente Realista con 1 clic (aleatorio real en tiempo real)
            document.getElementById("btnSimulateIncident")?.addEventListener("click", async () => {
                const res = await ApiClient.post("/api/alerts/simulate/", {});
                const alertObj = res.data?.alert || res.alert;
                if (alertObj) {
                    if (!NetworkStore.alerts.some(a => String(a.id) === String(alertObj.id))) {
                        alertObj.createdAtMs = Date.now();
                        alertObj.ttlSec = 95;
                        alertObj.isRealtimeAuto = true;
                        NetworkStore.alerts.unshift(alertObj);
                    }
                    RealtimeAlertEngine.recomputeLineSpeedFactors();
                    ControlCenterUI.renderAlertsPanel();
                    RealtimeAlertEngine.renderMapBeacons();
                    ControlCenterUI.appendTickerEvent(
                        alertObj.line_code || "PCCO",
                        alertObj.line_color || "#F59E0B",
                        alertObj.title
                    );
                } else {
                    await refreshNetworkDataAndRender();
                }
                showToast(`⚡ Incidente en vivo: ${res.data?.title || res.title || "Alerta emitida"}`);
            });

            // Botón activar/pausar eventos aleatorios automáticos en tiempo real
            document.getElementById("btnToggleAutoAlerts")?.addEventListener("click", (e) => {
                const active = RealtimeAlertEngine.toggleAutoGeneration();
                const btn = e.currentTarget;
                btn.classList.toggle("active", active);
                btn.textContent = active ? "● Auto-Eventos: ON" : "○ Auto-Eventos: PAUSA";
                showToast(active
                    ? "Generación automática de eventos en tiempo real ACTIVADA"
                    : "Generación automática de eventos PAUSADA");
            });

            // Filtros de alertas en PCCO
            document.getElementById("alertFilterChips")?.addEventListener("click", (e) => {
                const chip = e.target.closest("[data-alertfilter]");
                if (!chip) return;
                NetworkStore.alertFilter = chip.dataset.alertfilter || "all";
                document.querySelectorAll("#alertFilterChips .filter-chip").forEach(c => {
                    c.classList.toggle("active", c === chip);
                });
                ControlCenterUI.renderAlertsPanel();
            });

            // Clic en tarjeta de alerta -> volar a la estación afectada en el mapa
            document.getElementById("pccoAlertsList")?.addEventListener("click", (e) => {
                if (e.target.closest(".js-toggle-alert") || e.target.closest(".js-dispatch-from-alert")) return;
                const card = e.target.closest(".alert-card[data-focus-station-id]");
                if (!card) return;
                const stId = Number(card.dataset.focusStationId);
                const st = NetworkStore.stationsById.get(stId);
                if (st) {
                    const sp = SchematicMapEngine.logicalToSvgCoords(st.x, st.y);
                    SchematicMapEngine.flyToBox(sp.x - 520, sp.y - 360, 1040, 720);
                    this.selectStation(st.id);
                }
            });

            // Controles de Demanda Metropolitana 35M y Despacho de Trenes
            document.getElementById("demandScenarioSelect")?.addEventListener("change", (e) => {
                if (typeof DemandAndDispatchEngine !== "undefined") {
                    DemandAndDispatchEngine.setScenario(e.target.value);
                }
            });
            document.getElementById("btnToggleAutoDispatch")?.addEventListener("click", (e) => {
                if (typeof DemandAndDispatchEngine !== "undefined") {
                    const on = DemandAndDispatchEngine.toggleAutoDispatch();
                    e.currentTarget.classList.toggle("active", on);
                    e.currentTarget.textContent = on ? "🚆 Auto-Refuerzos: ON" : "🚆 Auto-Refuerzos: OFF";
                    showToast(on ? "Despacho automático de refuerzos activado" : "Despacho automático pausado (solo alertas)");
                }
            });
            document.getElementById("btnDispatchAllOvercrowded")?.addEventListener("click", async () => {
                if (typeof DemandAndDispatchEngine !== "undefined") {
                    await DemandAndDispatchEngine.dispatchAllNeeded();
                }
            });

            // Controles de Clima Norte del Estado de México
            document.getElementById("btnRefreshWeather")?.addEventListener("click", async () => {
                const sel = document.getElementById("weatherScenarioSelect");
                if (sel) sel.value = "live";
                await WeatherEngine.fetchLiveWeather(true);
            });
            document.getElementById("weatherScenarioSelect")?.addEventListener("change", async (e) => {
                const val = e.target.value;
                if (val === "live") {
                    await WeatherEngine.fetchLiveWeather(true);
                } else {
                    WeatherEngine.applyScenario(val);
                }
            });
            document.getElementById("topbarWeatherPill")?.addEventListener("click", () => {
                this.switchRightTab("pcco");
            });

            // Modal Nueva Alerta
            const modalAlert = document.getElementById("modalNewAlert");
            document.getElementById("btnOpenNewAlertModal")?.addEventListener("click", () => {
                modalAlert?.classList.remove("hidden");
            });
            document.getElementById("btnCloseAlertModal")?.addEventListener("click", () => {
                modalAlert?.classList.add("hidden");
            });
            document.getElementById("btnCancelAlertModal")?.addEventListener("click", () => {
                modalAlert?.classList.add("hidden");
            });

            document.getElementById("formCreateAlert")?.addEventListener("submit", async (e) => {
                e.preventDefault();
                const payload = {
                    title: document.getElementById("newAlertTitle").value,
                    line_code: document.getElementById("newAlertLine").value,
                    severity: document.getElementById("newAlertSeverity").value,
                    category: document.getElementById("newAlertCategory").value,
                    speed_factor: parseFloat(document.getElementById("newAlertSpeedFactor").value),
                    description: document.getElementById("newAlertDesc").value
                };
                await ApiClient.post("/api/alerts/create/", payload);
                modalAlert?.classList.add("hidden");
                await refreshNetworkDataAndRender();
                showToast("Nueva alerta emitida por el Puesto Central de Control");
            });

            // Selectores del Editor de Datos
            document.getElementById("editLineSelect")?.addEventListener("change", (e) => {
                const code = e.target.value;
                this.loadLineIntoEditor(code);
                NetworkStore.isolatedLineCode = code;
                SchematicMapEngine.renderTracksAndStations();
            });
            document.getElementById("editLineColorPicker")?.addEventListener("input", (e) => {
                const code = document.getElementById("editLineSelect")?.value;
                document.getElementById("editLineColor").value = e.target.value.toUpperCase();
                if (code) this.updateLineColor(code, e.target.value, { persist: false });
            });
            document.getElementById("editLineColorPicker")?.addEventListener("change", async (e) => {
                const code = document.getElementById("editLineSelect")?.value;
                if (code) await this.updateLineColor(code, e.target.value, { persist: true });
            });
            document.getElementById("editLineColor")?.addEventListener("input", (e) => {
                const hex = normalizeHexColor(e.target.value);
                const code = document.getElementById("editLineSelect")?.value;
                if (hex && code) {
                    document.getElementById("editLineColorPicker").value = hex;
                    this.updateLineColor(code, hex, { persist: false });
                }
            });
            document.getElementById("editLineColor")?.addEventListener("change", async (e) => {
                const hex = normalizeHexColor(e.target.value);
                const code = document.getElementById("editLineSelect")?.value;
                if (hex && code) {
                    await this.updateLineColor(code, hex, { persist: true });
                } else if (!hex) {
                    showToast("Color hexadecimal inválido. Usa formato #RRGGBB.");
                }
            });
            document.getElementById("editLineColorSwatches")?.addEventListener("click", async (e) => {
                const btn = e.target.closest(".line-color-swatch-btn");
                if (!btn) return;
                const code = document.getElementById("editLineSelect")?.value;
                if (code && btn.dataset.color) {
                    await this.updateLineColor(code, btn.dataset.color, { persist: true });
                }
            });
            document.getElementById("edActiveLineColorPicker")?.addEventListener("input", (e) => {
                const code = VisualEditorTools.getActiveLineCode();
                if (code) this.updateLineColor(code, e.target.value, { persist: false });
            });
            document.getElementById("edActiveLineColorPicker")?.addEventListener("change", async (e) => {
                const code = VisualEditorTools.getActiveLineCode();
                if (code) await this.updateLineColor(code, e.target.value, { persist: true });
            });

            // Guardar edición de Línea
            document.getElementById("formEditLine")?.addEventListener("submit", async (e) => {
                e.preventDefault();
                const code = document.getElementById("editLineSelect").value;
                const cleanName = String(document.getElementById("editLineName").value || "").trim();
                if (!cleanName) {
                    showToast("El nombre de la línea no puede quedar vacío");
                    return;
                }
                const premVal = String(document.getElementById("editLinePremFreq").value || "").trim();
                const rawPrem = premVal ? parseInt(premVal, 10) : NaN;
                const payload = {
                    name: cleanName,
                    color: document.getElementById("editLineColor").value,
                    route_title: String(document.getElementById("editLineRoute").value || "").trim() || cleanName,
                    network_type: document.getElementById("editLineNetworkType").value,
                    status: document.getElementById("editLineStatus").value,
                    premium_frequency_seconds: Number.isFinite(rawPrem) ? rawPrem : null,
                    first_train_time: document.getElementById("editLineFirstTrain").value,
                    last_train_time: document.getElementById("editLineLastTrain").value,
                    status_note: document.getElementById("editLineNote").value
                };
                const rawFreq = parseInt(document.getElementById("editLineFreq").value, 10);
                const rawSpeed = parseFloat(document.getElementById("editLineSpeed").value);
                const rawOcc = parseInt(document.getElementById("editLineOccupancy").value, 10);
                const rawLen = parseFloat(document.getElementById("editLineLength").value);
                const rawRad = parseFloat(document.getElementById("editLineRadius").value);
                if (Number.isFinite(rawFreq)) payload.frequency_seconds = rawFreq;
                if (Number.isFinite(rawSpeed)) payload.max_speed_kmh = rawSpeed;
                if (Number.isFinite(rawOcc)) payload.current_occupancy_pct = rawOcc;
                if (Number.isFinite(rawLen)) payload.length_km = rawLen;
                if (Number.isFinite(rawRad)) payload.min_curve_radius_m = rawRad;

                const res = await ApiClient.post(`/api/lines/${encodeURIComponent(code)}/update/`, payload);
                if (!res.ok) {
                    showToast(res.error || `Error al actualizar la Línea ${code}`);
                    return;
                }
                await refreshNetworkDataAndRender(true);
                this.loadLineIntoEditor(code);
                VisualEditorTools.initActiveLinePicker();
                this.setAutoSaveIndicator("editLineAutoSaveStatus", "saved", "✓ Guardado");
                const msgMode = res.server ? "" : " (guardado localmente)";
                showToast(`✓ Línea ${code} (${cleanName}) actualizada y guardada${msgMode}`);
            });

            // Autoguardado de nombre/ruta de línea y nombre de estación
            let lineNameSaveTimer = null;
            const triggerLineAutoSave = (immediate = false) => {
                const code = document.getElementById("editLineSelect")?.value;
                const nameVal = document.getElementById("editLineName")?.value;
                const routeVal = document.getElementById("editLineRoute")?.value;
                if (!code || !String(nameVal || "").trim()) return;
                clearTimeout(lineNameSaveTimer);
                if (immediate) {
                    this.autoSaveLineName(code, nameVal, routeVal);
                } else {
                    this.setAutoSaveIndicator("editLineAutoSaveStatus", "saving", "Escribiendo...");
                    lineNameSaveTimer = setTimeout(() => this.autoSaveLineName(code, nameVal, routeVal), 550);
                }
            };
            document.getElementById("editLineName")?.addEventListener("input", () => triggerLineAutoSave(false));
            document.getElementById("editLineName")?.addEventListener("blur", () => triggerLineAutoSave(true));
            document.getElementById("editLineName")?.addEventListener("change", () => triggerLineAutoSave(true));
            document.getElementById("editLineRoute")?.addEventListener("input", () => triggerLineAutoSave(false));
            document.getElementById("editLineRoute")?.addEventListener("blur", () => triggerLineAutoSave(true));

            document.getElementById("editLineNetworkType")?.addEventListener("change", (e) => {
                const code = document.getElementById("editLineSelect")?.value;
                const ln = NetworkStore.linesByCode.get(code);
                const box = document.getElementById("brtBranchesManagerBox");
                if (box) box.classList.toggle("hidden", e.target.value !== "bus_articulado");
                if (ln && e.target.value === "bus_articulado") {
                    this.renderBrtBranchesManager({ ...ln, network_type: "bus_articulado" });
                }
            });

            let stationNameSaveTimer = null;
            const editStNameEl = document.getElementById("editStationName");
            editStNameEl?.addEventListener("input", (e) => {
                const stId = Number(document.getElementById("editStationId")?.value || NetworkStore.selectedStationId);
                if (!stId) return;
                this.setAutoSaveIndicator("editStationNameSaveStatus", "saving", "Escribiendo...");
                clearTimeout(stationNameSaveTimer);
                stationNameSaveTimer = setTimeout(() => {
                    this.autoSaveStationName(stId, e.target.value, "editStationNameSaveStatus");
                }, 550);
            });
            editStNameEl?.addEventListener("blur", (e) => {
                const stId = Number(document.getElementById("editStationId")?.value || NetworkStore.selectedStationId);
                if (!stId) return;
                clearTimeout(stationNameSaveTimer);
                this.autoSaveStationName(stId, e.target.value, "editStationNameSaveStatus");
            });
            editStNameEl?.addEventListener("change", (e) => {
                const stId = Number(document.getElementById("editStationId")?.value || NetworkStore.selectedStationId);
                if (!stId) return;
                clearTimeout(stationNameSaveTimer);
                this.autoSaveStationName(stId, e.target.value, "editStationNameSaveStatus");
            });

            // Controles de Trayecto y Moldeado de Trazos de la Línea
            document.getElementById("btnIsolateAndEditTrack")?.addEventListener("click", () => {
                const code = document.getElementById("editLineSelect")?.value;
                const ln = NetworkStore.linesByCode.get(code);
                if (!ln) return;
                NetworkStore.isolatedLineCode = code;
                NetworkStore.editMode = true;
                document.getElementById("btnIsolateClear")?.removeAttribute("hidden");
                document.getElementById("btnToggleEditMode")?.setAttribute("aria-pressed", "true");
                document.getElementById("editModeBanner")?.classList.remove("hidden");
                this.renderLinesDirectory();
                SchematicMapEngine.renderTracksAndStations();
                SchematicMapEngine.renderEditHandles();

                if (ln.stops.length > 0) {
                    const xs = ln.stops.map(s => (NetworkStore.stationsById.get(s.station_id) || s).x);
                    const ys = ln.stops.map(s => (NetworkStore.stationsById.get(s.station_id) || s).y);
                    const minX = Math.min(...xs) - 180;
                    const minY = Math.min(...ys) - 180;
                    const boxW = Math.max(600, Math.max(...xs) - minX + 180);
                    const boxH = Math.max(450, Math.max(...ys) - minY + 180);
                    SchematicMapEngine.flyToBox(minX, minY, boxW, boxH);
                }
                showToast(`Moldeado activo en ${ln.name}: haz clic y arrastra sobre su trazo en el mapa`);
            });

            document.getElementById("btnClearLineWaypoints")?.addEventListener("click", async () => {
                const code = document.getElementById("editLineSelect")?.value;
                if (!code) return;
                try {
                    const res = await ApiClient.post(`/api/lines/${encodeURIComponent(code)}/route/`, {
                        clear_all_waypoints: true,
                        straighten_orthogonal: true
                    });
                    if (res.ok) {
                        await refreshNetworkDataAndRender(false);
                        this.loadLineIntoEditor(code);
                        const msgMode = res.server ? "" : " (guardado localmente)";
                        showToast(`✓ Trazos de Línea ${code} enderezados derecho (90° / 180°)${msgMode}`);
                    } else {
                        showToast(res.error || "No se pudieron enderezar los trazos");
                    }
                } catch (err) {
                    showToast("Error al enderezar trazos");
                }
            });

            document.getElementById("btnCircularizeLine")?.addEventListener("click", async () => {
                const code = document.getElementById("editLineSelect")?.value;
                if (!code) return;
                await this.circularizeLine(code);
            });

            document.getElementById("btnAddStationToRoute")?.addEventListener("click", () => {
                const stId = Number(document.getElementById("addRouteStationSelect")?.value);
                const st = NetworkStore.stationsById.get(stId);
                if (!st) return;
                const lineCode = document.getElementById("editLineSelect")?.value;
                const newStop = {
                    id: null,
                    station_id: st.id,
                    station_name: st.name,
                    branch: "main",
                    segment_infrastructure: st.infrastructure_type,
                    segment_status: st.operational_status,
                    depth_meters: st.depth_meters,
                    waypoints: [],
                    is_terminal_for_line: false
                };
                if (lineCode && NetworkStore.draftRouteStops.length >= 2) {
                    const ins = findBestInsertionForLine(lineCode, st.x, st.y);
                    const idx = Math.max(0, Math.min(NetworkStore.draftRouteStops.length, ins.insertIdx));
                    newStop.branch = ins.branch || "main";
                    NetworkStore.draftRouteStops.splice(idx, 0, newStop);
                } else {
                    NetworkStore.draftRouteStops.push(newStop);
                }
                this.renderLineRouteEditor();
            });

            document.getElementById("lineRouteStopsList")?.addEventListener("click", async (e) => {
                const termBtn = e.target.closest(".js-route-toggle-terminal");
                const strBtn = e.target.closest(".js-route-straighten-seg");
                const upBtn = e.target.closest(".js-route-move-up");
                const downBtn = e.target.closest(".js-route-move-down");
                const rmBtn = e.target.closest(".js-route-remove");
                const stops = NetworkStore.draftRouteStops;
                if (termBtn) {
                    const idx = Number(termBtn.dataset.idx);
                    const stopItem = stops[idx];
                    const code = document.getElementById("editLineSelect")?.value;
                    if (!stopItem || !code) return;
                    stopItem.is_terminal_for_line = !stopItem.is_terminal_for_line;
                    const st = NetworkStore.stationsById.get(stopItem.station_id);
                    if (st) {
                        const list = Array.isArray(st.terminal_lines) ? [...st.terminal_lines] : [];
                        const pos = list.indexOf(code);
                        if (stopItem.is_terminal_for_line && pos === -1) list.push(code);
                        if (!stopItem.is_terminal_for_line && pos >= 0) list.splice(pos, 1);
                        st.terminal_lines = list;
                        st.is_terminal = list.length > 0;
                        await ApiClient.post(`/api/stations/${st.id}/update/`, { terminal_lines: st.terminal_lines });
                        SchematicMapEngine.renderTracksAndStations();
                        if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                        showToast(`${stopItem.is_terminal_for_line ? "Marcada" : "Quitada"} ${st.name} como terminal de Línea ${code}`);
                    }
                    this.renderLineRouteEditor();
                } else if (strBtn) {
                    const idx = Number(strBtn.dataset.idx);
                    if (idx < stops.length - 1) {
                        const s1 = stops[idx];
                        const s2 = stops[idx + 1];
                        const st1 = NetworkStore.stationsById.get(s1.station_id);
                        const st2 = NetworkStore.stationsById.get(s2.station_id);
                        if (st1 && st2) {
                            const dx = st2.x - st1.x;
                            const dy = st2.y - st1.y;
                            if (Math.abs(dx) >= Math.abs(dy)) {
                                s1.waypoints = Math.abs(dy) < 0.5 ? [] : [[Math.round(st2.x * 2) / 2, Math.round(st1.y * 2) / 2]];
                            } else {
                                s1.waypoints = Math.abs(dx) < 0.5 ? [] : [[Math.round(st1.x * 2) / 2, Math.round(st2.y * 2) / 2]];
                            }
                            const lineCode = document.getElementById("editLineSelect")?.value;
                            const ln = NetworkStore.linesByCode.get(lineCode);
                            if (ln) {
                                ln.stops = [...stops];
                                ln.is_custom_modified = true;
                            }
                            if (s1.id) {
                                await ApiClient.post(`/api/line-segments/${s1.id}/waypoints/`, { waypoints: s1.waypoints });
                            }
                            this.renderLineRouteEditor();
                            SchematicMapEngine.renderTracksAndStations();
                            if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                            showToast(`✓ Tramo hacia ${st2.name} enderezado derecho a ${Math.abs(dx) >= Math.abs(dy) ? "180° (horizontal)" : "90° (vertical)"}`);
                        }
                    }
                } else if (upBtn) {
                    const idx = Number(upBtn.dataset.idx);
                    if (idx > 0) {
                        [stops[idx - 1], stops[idx]] = [stops[idx], stops[idx - 1]];
                        stops[idx - 1].waypoints = [];
                        stops[idx].waypoints = [];
                        stops.forEach((s, i) => { s.sequence = i; });
                        const lineCode = document.getElementById("editLineSelect")?.value;
                        const ln = NetworkStore.linesByCode.get(lineCode);
                        if (ln) {
                            ln.stops = [...stops];
                            ln.is_custom_modified = true;
                        }
                        this.renderLineRouteEditor();
                        SchematicMapEngine.renderTracksAndStations();
                        if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                    }
                } else if (downBtn) {
                    const idx = Number(downBtn.dataset.idx);
                    if (idx < stops.length - 1) {
                        [stops[idx + 1], stops[idx]] = [stops[idx], stops[idx + 1]];
                        stops[idx + 1].waypoints = [];
                        stops[idx].waypoints = [];
                        stops.forEach((s, i) => { s.sequence = i; });
                        const lineCode = document.getElementById("editLineSelect")?.value;
                        const ln = NetworkStore.linesByCode.get(lineCode);
                        if (ln) {
                            ln.stops = [...stops];
                            ln.is_custom_modified = true;
                        }
                        this.renderLineRouteEditor();
                        SchematicMapEngine.renderTracksAndStations();
                        if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                    }
                } else if (rmBtn) {
                    if (stops.length <= 2) {
                        showToast("Una línea debe conservar al menos 2 estaciones en su trayecto.");
                        return;
                    }
                    const idx = Number(rmBtn.dataset.idx);
                    const removedStop = stops[idx];
                    if (idx > 0 && stops[idx - 1]) stops[idx - 1].waypoints = [];
                    stops.splice(idx, 1);
                    stops.forEach((s, i) => { s.sequence = i; });

                    const lineCode = document.getElementById("editLineSelect")?.value;
                    const ln = NetworkStore.linesByCode.get(lineCode);
                    if (ln) {
                        ln.stops = [...stops];
                        ln.declared_stations_count = ln.stops.length;
                        ln.is_custom_modified = true;
                    }

                    if (removedStop) {
                        const hasOtherStops = stops.some(s => s.station_id === removedStop.station_id);
                        if (!hasOtherStops) {
                            const st = NetworkStore.stationsById.get(removedStop.station_id);
                            if (st) {
                                st.lines = (st.lines || []).filter(c => String(c).trim().toUpperCase() !== String(lineCode).trim().toUpperCase());
                                st.is_transfer = st.lines.length > 1;
                                if (Array.isArray(st.terminal_lines)) {
                                    st.terminal_lines = st.terminal_lines.filter(c => String(c).trim().toUpperCase() !== String(lineCode).trim().toUpperCase());
                                    st.is_terminal = st.terminal_lines.length > 0;
                                }
                                st.is_custom_modified = true;
                            }
                        }
                    }

                    this.renderLineRouteEditor();
                    SchematicMapEngine.renderTracksAndStations();
                    if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                    showToast(`Estación "${removedStop?.station_name || 'Parada'}" quitada de Línea ${lineCode}`);
                }
            });

            document.getElementById("btnSaveLineRoute")?.addEventListener("click", async () => {
                const code = document.getElementById("editLineSelect")?.value;
                if (!code || NetworkStore.draftRouteStops.length < 2) return;
                const terminalIds = NetworkStore.draftRouteStops
                    .filter(s => s.is_terminal_for_line)
                    .map(s => s.station_id);
                const res = await ApiClient.post(`/api/lines/${encodeURIComponent(code)}/route/`, {
                    stops: NetworkStore.draftRouteStops,
                    terminal_station_ids: terminalIds,
                    snap: true
                });
                if (res.ok) {
                    await refreshNetworkDataAndRender(true);
                    this.loadLineIntoEditor(code);
                    const msgMode = res.server ? "" : " (guardado localmente)";
                    showToast(`✓ Trayecto y terminales de Línea ${code} guardados (${NetworkStore.draftRouteStops.length} paradas)${msgMode}`);
                } else {
                    showToast(res.error || "No se pudo guardar el trayecto. Verifica las estaciones.");
                }
            });

            // Guardar edición de Estación
            document.getElementById("formEditStation")?.addEventListener("submit", async (e) => {
                e.preventDefault();
                const stId = Number(document.getElementById("editStationId")?.value || NetworkStore.selectedStationId);
                if (!stId) {
                    showToast("Selecciona una estación en el mapa para editar sus datos");
                    return;
                }
                const selectedTags = Array.from(
                    document.querySelectorAll("#editStationTagsGroup .tag-chip-btn.active")
                ).map(btn => btn.dataset.tagId).filter(Boolean);
                const selectedTerminals = Array.from(
                    document.querySelectorAll("#editStationTerminalsGroup .terminal-line-chip.active")
                ).map(btn => btn.dataset.lineCode).filter(Boolean);

                const primaryLineVal = document.getElementById("editStationPrimaryLine")?.value || "";
                const isCustomColorActive = Boolean(document.getElementById("editStationCustomColorActive")?.checked);
                const customColorVal = isCustomColorActive ? (document.getElementById("editStationCustomColor")?.value || "#0055A4") : "";

                const stObj = NetworkStore.stationsById.get(stId);
                let currentLines = (stObj && Array.isArray(stObj.lines)) ? [...stObj.lines] : [];
                if (primaryLineVal) {
                    if (currentLines.includes(primaryLineVal)) {
                        currentLines = [primaryLineVal, ...currentLines.filter(c => c !== primaryLineVal)];
                    } else {
                        currentLines.unshift(primaryLineVal);
                    }
                } else if (document.getElementById("editStationPrimaryLine")) {
                    currentLines = [];
                }

                const lineStatusesPayload = {};
                document.querySelectorAll("#editStationLineStatusesGroup .js-edit-line-status-select").forEach(sel => {
                    if (sel.dataset.lineCode && sel.value) {
                        lineStatusesPayload[sel.dataset.lineCode] = sel.value;
                    }
                });

                const payload = {
                    name: document.getElementById("editStationName").value,
                    infrastructure_type: document.getElementById("editStationInfra").value,
                    operational_status: document.getElementById("editStationStatus").value,
                    x: parseFloat(document.getElementById("editStationX").value),
                    y: parseFloat(document.getElementById("editStationY").value),
                    depth_meters: parseFloat(document.getElementById("editStationDepth").value),
                    platform_type: document.getElementById("editStationPlatform").value,
                    emergency_exits: parseInt(document.getElementById("editStationExits").value, 10),
                    has_psd: document.getElementById("editStationPsd").checked,
                    is_premium_stop: document.getElementById("editStationPremium").checked,
                    icon_tags: selectedTags,
                    terminal_lines: selectedTerminals,
                    lines: currentLines,
                    primary_line: primaryLineVal,
                    custom_color: customColorVal,
                    is_transfer: currentLines.length > 1
                };
                if (Object.keys(lineStatusesPayload).length > 0) {
                    payload.line_statuses = lineStatusesPayload;
                }
                const res = await ApiClient.post(`/api/stations/${stId}/update/`, payload);
                if (!res.ok) {
                    showToast(res.error || "Error al actualizar la estación");
                    return;
                }
                await refreshNetworkDataAndRender(true);
                this.selectStation(Number(stId));
                this.loadStationIntoEditor(Number(stId));
                const msgMode = res.server ? "" : " (guardado localmente)";
                showToast(`✓ Estación, correspondencias y estado actualizados${msgMode}`);
            });

            document.getElementById("editStationStatus")?.addEventListener("change", (e) => {
                const selects = Array.from(document.querySelectorAll("#editStationLineStatusesGroup .js-edit-line-status-select"));
                if (selects.length === 1) {
                    selects[0].value = e.target.value;
                }
            });

            // Botón Auto-alinear Recto en Formulario de Estación
            document.getElementById("btnAutoAlignStation")?.addEventListener("click", async () => {
                const stId = Number(document.getElementById("editStationId")?.value || NetworkStore.selectedStationId);
                if (stId) {
                    await this.autoAlignStation(stId);
                } else {
                    showToast("Selecciona una estación para auto-alinearla");
                }
            });

            // Botón Restaurar Plan Maestro original
            document.getElementById("btnResetMasterPlan")?.addEventListener("click", async () => {
                await ApiClient.post("/api/network/reset/", {});
                await refreshNetworkDataAndRender(true);
                showToast("Cartografía y datos restaurados al Plan Maestro SMyT original");
            });

            // =================================================================
            // EVENTOS DEL EDITOR VISUAL DE RED (HERRAMIENTAS, MODALES Y FORMS)
            // =================================================================
            document.getElementById("btnToolAddStation")?.addEventListener("click", () => {
                VisualEditorTools.setTool("add_station");
            });
            document.getElementById("btnToolAddLine")?.addEventListener("click", () => {
                VisualEditorTools.openNewLineModal();
            });
            document.getElementById("btnToolAddSegment")?.addEventListener("click", () => {
                VisualEditorTools.setTool("connect_segment");
            });
            document.getElementById("btnToolAddCorrespondence")?.addEventListener("click", () => {
                VisualEditorTools.setTool("add_correspondence");
            });
            document.getElementById("btnToolAddCorridor")?.addEventListener("click", () => {
                VisualEditorTools.setTool("add_corridor");
            });
            document.getElementById("btnExpandLineSpacing")?.addEventListener("click", async () => {
                await VisualEditorTools.expandActiveLineSpacing();
            });
            document.getElementById("btnCancelActiveTool")?.addEventListener("click", () => {
                VisualEditorTools.cancel();
            });

            // Clic en capa de pasillos de correspondencia para alinear, poner en obra, eliminar o inspeccionar
            document.getElementById("svgLayerCorridors")?.addEventListener("click", async (e) => {
                const snapBtn = e.target.closest(".corridor-snap-btn");
                if (snapBtn) {
                    e.stopPropagation();
                    const corrId = snapBtn.dataset.corridorId;
                    if (corrId) await this.autoAlignCorridor(corrId, "octilinear");
                    return;
                }

                const constBtn = e.target.closest(".corridor-const-btn");
                if (constBtn) {
                    e.stopPropagation();
                    const corrId = constBtn.dataset.corridorId;
                    if (corrId) await this.toggleCorridorConstruction(corrId);
                    return;
                }

                const delBtn = e.target.closest(".corridor-delete-btn");
                if (delBtn) {
                    e.stopPropagation();
                    const corrId = delBtn.dataset.corridorId;
                    if (corrId && confirm("¿Deseas eliminar este pasillo de correspondencia?")) {
                        await ApiClient.deleteTransferCorridor(corrId);
                        NetworkStore.removeTransferCorridor(corrId);
                        SchematicMapEngine.renderCorridors();
                        SchematicMapEngine.renderEditHandles();
                        showToast("Pasillo de correspondencia eliminado");
                    }
                    return;
                }

                const corrEl = e.target.closest(".svg-transfer-corridor");
                if (corrEl) {
                    e.stopPropagation();
                    const corrId = corrEl.dataset.corridorId;
                    const corr = NetworkStore.transferCorridorsById.get(corrId);
                    if (corr) {
                        const s1Id = Number(corr.station1_id || corr.from_station_id);
                        if (s1Id) ControlCenterUI.selectStation(s1Id);
                        const isConst = corr.status === "construction";
                        showToast(`${isConst ? "🚧 Pasillo en construcción" : "🚶 Pasillo de correspondencia"}: ${corr.station1_name || 'Estación'} ⇄ ${corr.station2_name || 'Estación'} (${corr.distance_meters || 120}m · ~${corr.walking_minutes || 2} min)`);
                    }
                }
            });

            // Botón Enderezar Línea Activa a 45°/90° (Snap Octilineal estilo MetroMapMaker)
            document.getElementById("btnStraightenActiveLine")?.addEventListener("click", async () => {
                const lineCode = VisualEditorTools.getActiveLineCode();
                await this.straightenLineTracks(lineCode);
                showToast(`✓ Trazos de Línea ${lineCode} enderezados y alineados a 45°/90°`);
            });

            // Botón Auto-alinear Pasillos de Correspondencia (Snap 0°/45°/90°)
            document.getElementById("btnAutoAlignCorridors")?.addEventListener("click", async () => {
                await this.autoAlignAllCorridors("octilinear");
            });

            // Deshacer y Rehacer
            document.getElementById("btnEditorUndo")?.addEventListener("click", () => {
                HistoryManager.undo();
            });
            document.getElementById("btnEditorRedo")?.addEventListener("click", () => {
                HistoryManager.redo();
            });

            // Guardar y Descartar Capa de Usuario
            document.getElementById("btnSaveUserLayer")?.addEventListener("click", async () => {
                try {
                    const res = await ApiClient.post("/api/editor/save/", {});
                    if (res.ok) {
                        const resData = res.data || res;
                        const msgMode = res.server ? "en servidor y local" : "en almacenamiento local";
                        showToast(`💾 Capa de red guardada con éxito (${msgMode})`);
                    } else {
                        showToast(res.error || "Error al guardar capa de usuario");
                    }
                } catch (err) {
                    showToast("Error al guardar capa");
                }
            });

            document.getElementById("btnDiscardUserLayer")?.addEventListener("click", async () => {
                if (confirm("¿Deseas descartar todas las modificaciones y volver al Plan Maestro original?")) {
                    try {
                        ApiClient.clearStoredEdits();
                        await ApiClient.post("/api/editor/discard/", {});
                        HistoryManager.undoStack = [];
                        HistoryManager.redoStack = [];
                        HistoryManager.updateButtons();
                        await refreshNetworkDataAndRender(true);
                        showToast("↺ Red restaurada al Plan Maestro original");
                    } catch (err) {
                        showToast("Error al descartar modificaciones");
                    }
                }
            });

            // Exportar e Importar Respaldo JSON de usuario
            document.getElementById("btnExportUserLayerJson")?.addEventListener("click", () => {
                ApiClient.exportEditsAsJson();
            });
            document.getElementById("btnImportUserLayerJson")?.addEventListener("click", () => {
                document.getElementById("inputImportUserLayerJson")?.click();
            });
            document.getElementById("inputImportUserLayerJson")?.addEventListener("change", async (e) => {
                const file = e.target.files?.[0];
                if (file) {
                    await ApiClient.importEditsFromFile(file);
                    e.target.value = "";
                }
            });

            // Cerrar Modales
            const closeAllEditorModals = () => {
                document.getElementById("modalNewStation")?.classList.add("hidden");
                document.getElementById("modalNewLine")?.classList.add("hidden");
                document.getElementById("modalNewSegment")?.classList.add("hidden");
                document.getElementById("modalNewCorrespondence")?.classList.add("hidden");
                ContextMenuManager.hide();
                VisualEditorTools.pendingLineCaller = null;
                VisualEditorTools.cancel();
            };

            document.getElementById("btnCloseNewStationModal")?.addEventListener("click", closeAllEditorModals);
            document.getElementById("btnCancelNewStationModal")?.addEventListener("click", closeAllEditorModals);
            document.getElementById("btnCloseNewLineModal")?.addEventListener("click", closeAllEditorModals);
            document.getElementById("btnCancelNewLineModal")?.addEventListener("click", closeAllEditorModals);
            document.getElementById("btnCloseNewSegmentModal")?.addEventListener("click", closeAllEditorModals);
            document.getElementById("btnCancelNewSegmentModal")?.addEventListener("click", closeAllEditorModals);
            document.getElementById("btnCloseNewCorrModal")?.addEventListener("click", closeAllEditorModals);
            document.getElementById("btnCancelNewCorrModal")?.addEventListener("click", closeAllEditorModals);

            // Botones de acción directa: Crear Nueva Estación
            document.getElementById("btnQuickAddStation")?.addEventListener("click", () => {
                VisualEditorTools.openNewStationModal();
            });
            document.getElementById("btnOpenNewStationFromEditor")?.addEventListener("click", () => {
                VisualEditorTools.openNewStationModal();
            });

            document.getElementById("btnCreateLineFromStationModal")?.addEventListener("click", () => {
                VisualEditorTools.pendingLineCaller = "station";
                VisualEditorTools.openNewLineModal();
            });

            document.getElementById("btnCreateLineFromSegmentModal")?.addEventListener("click", () => {
                VisualEditorTools.pendingLineCaller = "segment";
                VisualEditorTools.openNewLineModal();
            });

            // Sincronizar selector de color en Modal Nueva Línea
            document.getElementById("newLineColorPicker")?.addEventListener("input", (e) => {
                const textInput = document.getElementById("newLineColor");
                if (textInput) textInput.value = e.target.value.toUpperCase();
            });

            // 1. Envío Formulario Modal: Crear Estación (100% funcional y reactivo)
            document.getElementById("formCreateStationModal")?.addEventListener("submit", async (e) => {
                e.preventDefault();
                const name = document.getElementById("newStationName").value.trim();
                if (!name) {
                    showToast("El nombre de la estación es obligatorio");
                    return;
                }
                const xVal = parseFloat(document.getElementById("newStationX").value);
                const yVal = parseFloat(document.getElementById("newStationY").value);
                const x = isNaN(xVal) ? 2120.0 : xVal;
                const y = isNaN(yVal) ? 1860.0 : yVal;
                const infra = document.getElementById("newStationInfra").value;
                const status = document.getElementById("newStationStatus").value;
                const initLine = document.getElementById("newStationInitialLine").value;
                const s1Val = document.getElementById("newStationInsertS1")?.value;
                const s2Val = document.getElementById("newStationInsertS2")?.value;
                let s1Id = s1Val ? Number(s1Val) : null;
                let s2Id = s2Val ? Number(s2Val) : null;

                if (!s1Id && !s2Id && initLine) {
                    const detected = findBestSegmentForPoint(initLine, x, y);
                    if (detected) {
                        s1Id = detected.s1Id;
                        s2Id = detected.s2Id;
                    }
                }

                const payload = {
                    name,
                    x,
                    y,
                    infrastructure_type: infra || "subterraneo",
                    operational_status: status || "operational",
                    lines: initLine ? [initLine] : [],
                    initial_line: initLine || null,
                    line_code: initLine || null,
                    s1_id: s1Id,
                    s2_id: s2Id
                };

                try {
                    const res = await ApiClient.post("/api/stations/create/", payload);
                    if (!res.ok) {
                        showToast(res.error || "Error al crear la estación");
                        return;
                    }
                    const resData = res.data || res;
                    closeAllEditorModals();
                    await refreshNetworkDataAndRender(true);
                    const stObj = resData.station || payload;
                    if (stObj.id) this.selectStation(stObj.id);
                    if (stObj.x && stObj.y) {
                        SchematicMapEngine.flyToBox(stObj.x - 300, stObj.y - 200, 600, 400);
                    }
                    HistoryManager.push({
                        type: "station_create",
                        stationId: stObj.id,
                        description: `Crear estación "${name}"`
                    });
                    const msgMode = res.server ? "" : " (guardado localmente)";
                    showToast(`✓ Estación "${name}" creada exitosamente${msgMode}`);
                } catch (err) {
                    showToast("Error al crear estación");
                }
            });

            // 2. Envío Formulario Modal: Crear Línea
            document.getElementById("formCreateLineModal")?.addEventListener("submit", async (e) => {
                e.preventDefault();
                const code = document.getElementById("newLineCode").value.trim().toUpperCase();
                const name = document.getElementById("newLineName").value.trim();
                const color = document.getElementById("newLineColor").value.trim();
                const netType = document.getElementById("newLineNetType").value;
                const subType = document.getElementById("newLineSubType").value;

                if (!code || !name) {
                    showToast("Código y nombre de línea son obligatorios");
                    return;
                }

                try {
                    const res = await ApiClient.post("/api/lines/create/", {
                            code,
                            name,
                            color,
                            network_type: netType,
                            line_subtype: subType
                        });
                    if (!res.ok) {
                        showToast(res.error || "Error al crear la línea");
                        return;
                    }
                    await refreshNetworkDataAndRender();
                    NetworkStore.isolatedLineCode = code;
                    this.renderLinesDirectory();
                    this.populateEditorSelects();

                    HistoryManager.push({
                        type: "line_create",
                        lineCode: code,
                        description: `Crear Línea ${code}`
                    });
                    const msgMode = res.server ? "" : " (guardado localmente)";
                    showToast(`✓ Línea ${code} creada exitosamente${msgMode}`);

                    if (VisualEditorTools.pendingLineCaller === "station") {
                        VisualEditorTools.pendingLineCaller = null;
                        document.getElementById("modalNewLine")?.classList.add("hidden");
                        const selLine = document.getElementById("newStationInitialLine");
                        if (selLine) {
                            selLine.innerHTML = '<option value="">(Ninguna: estación independiente / huérfana)</option>' +
                                NetworkStore.lines.map(l =>
                                    `<option value="${escapeHtml(l.code)}" ${code === l.code ? "selected" : ""}>Línea ${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
                                ).join("");
                            selLine.value = code;
                        }
                    } else if (VisualEditorTools.pendingLineCaller === "segment") {
                        VisualEditorTools.pendingLineCaller = null;
                        document.getElementById("modalNewLine")?.classList.add("hidden");
                        const selLine = document.getElementById("newSegmentLineSelect");
                        if (selLine) {
                            selLine.innerHTML = NetworkStore.lines.map(l =>
                                `<option value="${escapeHtml(l.code)}" ${code === l.code ? "selected" : ""}>Línea ${escapeHtml(l.code)} · ${escapeHtml(l.name)}</option>`
                            ).join("");
                            selLine.value = code;
                        }
                    } else {
                        closeAllEditorModals();
                    }
                } catch (err) {
                    showToast("Error de conexión al crear línea");
                }
            });

            // 3. Envío Formulario Modal: Conectar Tramo
            document.getElementById("formCreateSegmentModal")?.addEventListener("submit", async (e) => {
                e.preventDefault();
                const lineCode = document.getElementById("newSegmentLineSelect").value;
                const fromId = parseInt(document.getElementById("newSegmentFromSelect").value);
                const toId = parseInt(document.getElementById("newSegmentToSelect").value);

                if (fromId === toId) {
                    showToast("Selecciona dos estaciones distintas para conectar el tramo");
                    return;
                }

                try {
                    const res = await ApiClient.post("/api/line-segments/create/", {
                            line_code: lineCode,
                            from_station_id: fromId,
                            to_station_id: toId
                        });
                    if (!res.ok) {
                        showToast(res.error || "Error al conectar el tramo");
                        return;
                    }
                    closeAllEditorModals();
                    await refreshNetworkDataAndRender();
                    HistoryManager.push({
                        type: "segment_create",
                        lineCode,
                        fromId,
                        toId,
                        description: `Conectar tramo en Línea ${lineCode}`
                    });
                    const msgMode = res.server ? "" : " (guardado localmente)";
                    showToast(`✓ Tramo conectado en Línea ${lineCode}${msgMode}`);
                } catch (err) {
                    showToast("Error al conectar tramo");
                }
            });

            // 4. Envío Formulario Modal: Agregar Correspondencia
            const submitCorrAction = async (stId, lineCodes) => {
                try {
                    const payload = NetworkStore.createCorrespondencePayload
                        ? NetworkStore.createCorrespondencePayload(stId, lineCodes)
                        : (Array.isArray(lineCodes)
                            ? { station_id: stId, target_line_codes: lineCodes }
                            : { station_id: stId, target_line_code: lineCodes });
                    const res = await ApiClient.post("/api/correspondences/create/", payload);
                    if (!res.ok) {
                        showToast(res.error || "Error al establecer correspondencia");
                        return;
                    }
                    const resData = res.data || res;
                    closeAllEditorModals();
                    await refreshNetworkDataAndRender();
                    this.selectStation(stId);
                    this.loadStationIntoEditor(stId);
                    this.populateCorrespondenceSubtab();
                    const addedNames = resData.added_lines && resData.added_lines.length > 0
                        ? resData.added_lines.join(", ")
                        : (Array.isArray(lineCodes) ? lineCodes.join(", ") : lineCodes);
                    const totalCount = resData.total_lines_count || (resData.served_lines ? resData.served_lines.length : "?");
                    HistoryManager.push({
                        type: "correspondence_create",
                        stationId: stId,
                        lineCodes: Array.isArray(lineCodes) ? lineCodes : [lineCodes],
                        description: `Correspondencia Línea(s) ${addedNames} en ${resData.station_name || "estación"}`
                    });
                    const msgMode = res.server ? "" : " (guardado localmente)";
                    showToast(`✓ Correspondencia establecida con Línea(s) ${addedNames} en ${resData.station_name || "estación"} (${totalCount}/10 líneas)${msgMode}`);
                } catch (err) {
                    showToast("Error al crear correspondencia");
                }
            };

            document.getElementById("formCreateCorrModal")?.addEventListener("submit", async (e) => {
                e.preventDefault();
                const stVal = document.getElementById("modalCorrStationSelect")?.value;
                const stId = parseInt(stVal);
                if (!stId) {
                    showToast("Selecciona una estación existente");
                    return;
                }
                const checkedCbs = Array.from(document.querySelectorAll("#modalCorrLinesChecklist .js-corr-line-checkbox:checked"));
                let lineCodes = checkedCbs.map(cb => cb.value);
                if (lineCodes.length === 0) {
                    const sel = document.getElementById("modalCorrLineSelect");
                    if (sel && sel.value) {
                        lineCodes = Array.from(sel.selectedOptions).map(o => o.value).filter(Boolean);
                    }
                }
                if (lineCodes.length === 0) {
                    showToast("Selecciona al menos una línea destino para la correspondencia.");
                    return;
                }
                await submitCorrAction(stId, lineCodes);
            });

            document.getElementById("formEditCorrespondence")?.addEventListener("submit", async (e) => {
                e.preventDefault();
                const stVal = document.getElementById("corrStationSelect")?.value;
                const stId = parseInt(stVal);
                if (!stId) {
                    showToast("Haz clic en una estación en el mapa para conectar correspondencia");
                    return;
                }
                const checkedCbs = Array.from(document.querySelectorAll("#corrTargetLinesChecklist .js-corr-line-checkbox:checked"));
                let lineCodes = checkedCbs.map(cb => cb.value);
                if (lineCodes.length === 0) {
                    const sel = document.getElementById("corrTargetLineSelect");
                    if (sel && sel.value) {
                        lineCodes = Array.from(sel.selectedOptions).map(o => o.value).filter(Boolean);
                    }
                }
                if (lineCodes.length === 0) {
                    showToast("Selecciona al menos una línea destino para la correspondencia.");
                    return;
                }
                await submitCorrAction(stId, lineCodes);
            });

            document.getElementById("corrStationsList")?.addEventListener("click", async (e) => {
                const rmBtn = e.target.closest(".js-remove-corr-btn");
                if (rmBtn) {
                    e.preventDefault();
                    e.stopPropagation();
                    const stId = Number(rmBtn.dataset.stationId);
                    const lineCode = rmBtn.dataset.lineCode;
                    if (!stId || !lineCode) return;
                    await this.disconnectStationFromLine(stId, lineCode);
                    return;
                }
                const stLink = e.target.closest(".js-select-corr-st");
                if (stLink) {
                    e.preventDefault();
                    e.stopPropagation();
                    const stId = Number(stLink.dataset.stationId);
                    if (stId) {
                        this.selectStation(stId);
                    }
                }
            });

            // Accesibilidad por teclado:
            // '/' enfoca el buscador (y despliega el menú lateral si estaba oculto)
            // '[' muestra / oculta el menú lateral izquierdo
            // 'Escape' cierra modales y herramientas activas
            // 'Ctrl+Z' / 'Cmd+Z' Deshacer
            // 'Ctrl+Y' / 'Cmd+Y' / 'Ctrl+Shift+Z' Rehacer
            window.addEventListener("keydown", (e) => {
                if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
                    e.preventDefault();
                    this.setLeftSidebarCollapsed(false);
                    searchInput?.focus();
                } else if (e.key === "[" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
                    e.preventDefault();
                    this.toggleLeftSidebar();
                } else if (e.key === "Escape") {
                    modalAlert?.classList.add("hidden");
                    dropdown?.classList.add("hidden");
                    closeAllEditorModals();
                } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
                    if (!["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
                        e.preventDefault();
                        HistoryManager.undo();
                    }
                } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) {
                    if (!["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
                        e.preventDefault();
                        HistoryManager.redo();
                    }
                }
            });
        },

        updateTargetLinesForStation(stId) {
            const selLine = document.getElementById("corrTargetLineSelect");
            const checklist = document.getElementById("corrTargetLinesChecklist");
            const capacityBadge = document.getElementById("corrCapacityBadge");
            const currentLinesText = document.getElementById("corrStationCurrentLinesText");
            const submitBtn = document.getElementById("btnSubmitAddCorrespondence");

            const st = NetworkStore.stationsById.get(Number(stId));
            const served = st && Array.isArray(st.lines) ? new Set(st.lines) : new Set();
            const currentCount = served.size;
            const remainingQuota = Math.max(0, 10 - currentCount);

            if (currentLinesText && st) {
                currentLinesText.textContent = `Líneas actuales: ${st.lines.join(", ") || "Ninguna"}`;
            }
            if (capacityBadge) {
                capacityBadge.textContent = `${currentCount}/10 líneas`;
                capacityBadge.style.background = currentCount >= 10 ? "#fee2e2" : "#e2e8f0";
                capacityBadge.style.color = currentCount >= 10 ? "#b91c1c" : "#334155";
            }
            if (submitBtn) {
                submitBtn.disabled = remainingQuota <= 0;
            }

            const availableLines = NetworkStore.lines.filter(l => !served.has(l.code));
            renderCorrespondenceLinesChecklist(checklist, selLine, availableLines, remainingQuota);

            // Botones rápidas Todas / Limpiar en sidebar
            const btnAll = document.getElementById("btnSelectAllSidebarLines");
            if (btnAll && !btnAll.dataset.bound) {
                btnAll.dataset.bound = "true";
                btnAll.addEventListener("click", () => {
                    const cbs = checklist ? Array.from(checklist.querySelectorAll(".js-corr-line-checkbox")) : [];
                    let checkedSoFar = 0;
                    cbs.forEach(cb => {
                        if (checkedSoFar < remainingQuota) {
                            cb.checked = true;
                            checkedSoFar++;
                        } else {
                            cb.checked = false;
                        }
                    });
                    if (selLine) {
                        const checked = cbs.filter(c => c.checked);
                        if (checked.length === 1) {
                            selLine.value = checked[0].value;
                        } else {
                            selLine.value = "";
                        }
                    }
                });
            }

            const btnClear = document.getElementById("btnClearSidebarLines");
            if (btnClear && !btnClear.dataset.bound) {
                btnClear.dataset.bound = "true";
                btnClear.addEventListener("click", () => {
                    const cbs = checklist ? checklist.querySelectorAll(".js-corr-line-checkbox") : [];
                    cbs.forEach(cb => { cb.checked = false; });
                    if (selLine) {
                        selLine.value = "";
                    }
                });
            }
        },

        updateCorrespondenceSelectedStation(st) {
            const corrStationSel = document.getElementById("corrStationSelect");
            const modalCorrSel = document.getElementById("modalCorrStationSelect");
            const nameEl = document.getElementById("corrSelectedStationName");
            if (st) {
                if (corrStationSel) corrStationSel.value = String(st.id);
                if (nameEl) nameEl.textContent = st.name;
                if (modalCorrSel && modalCorrSel.value !== String(st.id)) {
                    modalCorrSel.value = String(st.id);
                }
                this.updateTargetLinesForStation(st.id);
            } else {
                if (corrStationSel) corrStationSel.value = "";
                if (nameEl) nameEl.textContent = "Haz clic en una estación del mapa";
            }
        },

        populateCorrespondenceSubtab() {
            const selStation = document.getElementById("corrStationSelect");
            const listContainer = document.getElementById("corrStationsList");
            const nameEl = document.getElementById("corrSelectedStationName");

            const initialId = NetworkStore.selectedStationId;
            const currentSt = initialId ? NetworkStore.stationsById.get(initialId) : null;

            if (selStation) {
                if (selStation.tagName === "SELECT") {
                    const sorted = NetworkStore.getSortedStations();
                    selStation.innerHTML = sorted.map(s => {
                        const lList = Array.isArray(s.lines) && s.lines.length > 0 ? ` (Líneas: ${s.lines.join("/")})` : "";
                        return `<option value="${s.id}">${escapeHtml(s.name)}${escapeHtml(lList)}</option>`;
                    }).join("");
                    if (initialId) selStation.value = String(initialId);
                } else {
                    selStation.value = initialId ? String(initialId) : "";
                }
            }

            if (currentSt) {
                if (nameEl) nameEl.textContent = currentSt.name;
                this.updateTargetLinesForStation(currentSt.id);
            } else if (nameEl) {
                nameEl.textContent = "Haz clic en una estación del mapa";
            }

            if (listContainer) {
                const transferStations = NetworkStore.stations.filter(s => s.is_transfer || (Array.isArray(s.lines) && s.lines.length > 1));
                listContainer.innerHTML = transferStations.map(s => `
                    <div class="corr-station-chip" data-station-id="${s.id}">
                        <div class="station-name-link js-select-corr-st" style="cursor:pointer; font-weight:600;" data-station-id="${s.id}">
                            ${escapeHtml(s.name)}
                        </div>
                        <div class="corr-lines-badges">
                            ${(Array.isArray(s.lines) ? s.lines : []).map(c => {
                                const ln = NetworkStore.linesByCode.get(c);
                                const bg = ln ? ln.color : "#475569";
                                const fg = getBadgeTextColor(bg, "#FFFFFF");
                                const isConst = SchematicMapEngine.getStationLineStatus(s, c) === "construction";
                                return `
                                    <span class="corr-line-badge" style="background:${bg}; color:${fg}; display:inline-flex; align-items:center; gap:4px; padding:2px 6px; border-radius:4px; margin-right:4px;${isConst ? " outline:2px dashed #D97706;" : ""}" title="${isConst ? "En Construcción" : "Operativa"}">
                                        ${escapeHtml(c)}${isConst ? " 🚧" : ""}
                                        <button type="button" class="js-remove-corr-btn" data-station-id="${s.id}" data-line-code="${escapeHtml(c)}" title="Desconectar Línea ${escapeHtml(c)}" style="background:none; border:none; color:inherit; cursor:pointer; font-weight:bold; font-size:11px; padding:0; line-height:1; opacity:0.85;">×</button>
                                    </span>
                                `;
                            }).join("")}
                        </div>
                    </div>
                `).join("") || '<p style="font-size:11px; color:var(--text-muted); padding:4px;">No hay correspondencias registradas</p>';
            }
        }
    };

    // =========================================================================
    // 7. MOTOR DE CLIMA REAL (NORTE DEL ESTADO DE MÉXICO) Y ALERTAS EN VIVO
    // =========================================================================
    const WeatherEngine = {
        current: null,
        pollTimer: null,
        lastNotifiedKey: null,

        SCENARIOS: {
            clear: {
                condition_key: "clear",
                condition_label: "Despejado / Parcialmente Nublado",
                icon: "⛅",
                temp_c: 21.0,
                humidity_pct: 46,
                wind_kmh: 11.0,
                wind_gusts_kmh: 16.0,
                precipitation_mm: 0.0,
                source: "Escenario Nominal EdoMex Norte",
                protocol: {
                    surface_speed_factor: 1.00,
                    elevated_speed_factor: 1.00,
                    underground_speed_factor: 1.00,
                    braking_multiplier: 1.00,
                    severity: "info",
                    action_label: "Operación Nominal sin Restricciones",
                    action_description: "Adherencia óptima en vía. Frenado estándar CBTC y velocidad comercial al 100%."
                }
            },
            heat: {
                condition_key: "heat",
                condition_label: "Calor Extremo / Dilatación Térmica",
                icon: "☀️",
                temp_c: 32.5,
                humidity_pct: 28,
                wind_kmh: 14.0,
                wind_gusts_kmh: 22.0,
                precipitation_mm: 0.0,
                source: "Simulación Climática EdoMex Norte",
                protocol: {
                    surface_speed_factor: 0.85,
                    elevated_speed_factor: 0.85,
                    underground_speed_factor: 0.95,
                    braking_multiplier: 1.15,
                    severity: "warning",
                    action_label: "Precaución Térmica en Vía (85% vel.)",
                    action_description: "Reducción preventiva al 85% por dilatación térmica de riel en superficie y frenado 115%."
                }
            },
            fog: {
                condition_key: "fog",
                condition_label: "Neblina Densa / Visibilidad Reducida",
                icon: "🌫️",
                temp_c: 10.5,
                humidity_pct: 92,
                wind_kmh: 6.0,
                wind_gusts_kmh: 9.0,
                precipitation_mm: 0.0,
                source: "Simulación Climática EdoMex Norte",
                protocol: {
                    surface_speed_factor: 0.72,
                    elevated_speed_factor: 0.70,
                    underground_speed_factor: 0.95,
                    braking_multiplier: 1.35,
                    severity: "warning",
                    action_label: "Marcha por Balizas CBTC y Frenado 135%",
                    action_description: "Baja visibilidad en corredor norte; luces altas de convoy y frenado anticipado en aproximación."
                }
            },
            light_rain: {
                condition_key: "light_rain",
                condition_label: "Lluvia Ligera / Piso Húmedo",
                icon: "🌦️",
                temp_c: 15.8,
                humidity_pct: 81,
                wind_kmh: 16.0,
                wind_gusts_kmh: 26.0,
                precipitation_mm: 1.8,
                source: "Simulación Climática EdoMex Norte",
                protocol: {
                    surface_speed_factor: 0.75,
                    elevated_speed_factor: 0.72,
                    underground_speed_factor: 0.95,
                    braking_multiplier: 1.40,
                    severity: "warning",
                    action_label: "Frenado Anticipado por Piso Húmedo",
                    action_description: "Frenado progresivo anticipado (140%) y velocidad al 72%–75% en tramos al aire libre."
                }
            },
            high_wind: {
                condition_key: "high_wind",
                condition_label: "Viento Fuerte / Rachas ≥ 40 km/h",
                icon: "💨",
                temp_c: 18.2,
                humidity_pct: 42,
                wind_kmh: 36.0,
                wind_gusts_kmh: 49.0,
                precipitation_mm: 0.0,
                source: "Simulación Climática EdoMex Norte",
                protocol: {
                    surface_speed_factor: 0.82,
                    elevated_speed_factor: 0.68,
                    underground_speed_factor: 1.00,
                    braking_multiplier: 1.30,
                    severity: "warning",
                    action_label: "Restricción en Viaductos Elevados y BRT",
                    action_description: "Reducción al 68% en tramos elevados y control lateral en autobuses articulados por rachas."
                }
            },
            heavy_rain: {
                condition_key: "heavy_rain",
                condition_label: "Lluvia Fuerte / Chubasco",
                icon: "🌧️",
                temp_c: 14.2,
                humidity_pct: 90,
                wind_kmh: 24.0,
                wind_gusts_kmh: 38.0,
                precipitation_mm: 6.4,
                source: "Simulación Climática EdoMex Norte",
                protocol: {
                    surface_speed_factor: 0.55,
                    elevated_speed_factor: 0.52,
                    underground_speed_factor: 0.88,
                    braking_multiplier: 1.65,
                    severity: "warning",
                    action_label: "Marcha de Seguridad + Frenado Extendido",
                    action_description: "Reducción a 52%–55% en superficie/elevado y distancia de frenado al 165%; cárcamos N+2 activos."
                }
            },
            storm_hail: {
                condition_key: "storm_hail",
                condition_label: "Tormenta Eléctrica / Granizada",
                icon: "⛈️",
                temp_c: 11.4,
                humidity_pct: 95,
                wind_kmh: 34.0,
                wind_gusts_kmh: 58.0,
                precipitation_mm: 14.5,
                source: "Simulación Climática EdoMex Norte",
                protocol: {
                    surface_speed_factor: 0.38,
                    elevated_speed_factor: 0.35,
                    underground_speed_factor: 0.82,
                    braking_multiplier: 2.00,
                    severity: "critical",
                    action_label: "Frenado Preventivo Severo (35%–38% vel.)",
                    action_description: "Frenado anticipado al 200%, marcha de seguridad extrema en vía expuesta y retención controlada."
                }
            }
        },

        iconForCondition(key) {
            return this.SCENARIOS[key]?.icon || "⛅";
        },

        classifyRawWeather(tempC, hum, wind, gusts, precip, wmo) {
            let key = "clear";
            if (wmo >= 95 || precip >= 10.0) key = "storm_hail";
            else if (precip >= 3.5 || [63, 65, 81, 82].includes(wmo)) key = "heavy_rain";
            else if (Math.max(wind, gusts) >= 40.0) key = "high_wind";
            else if (precip > 0.1 || [51, 53, 55, 61, 80].includes(wmo)) key = "light_rain";
            else if ([45, 48].includes(wmo) || (hum >= 88 && tempC <= 14.0)) key = "fog";
            else if (tempC >= 31.0) key = "heat";
            const tpl = this.SCENARIOS[key];
            return {
                ...tpl,
                temp_c: tempC,
                humidity_pct: hum,
                wind_kmh: wind,
                wind_gusts_kmh: gusts,
                precipitation_mm: precip
            };
        },

        getSpeedFactorForTrain(train, infraType) {
            if (!this.current || !this.current.protocol) return 1.0;
            const p = this.current.protocol;
            if (train.networkType === "bus_articulado" || infraType === "superficial") {
                return Number(p.surface_speed_factor ?? 1.0);
            }
            if (infraType === "elevado") {
                return Number(p.elevated_speed_factor ?? 1.0);
            }
            return Number(p.underground_speed_factor ?? 1.0);
        },

        getBrakingMultiplier(infraType) {
            if (!this.current || !this.current.protocol) return 1.0;
            if (infraType === "tunel_profundo" || infraType === "subterraneo") {
                return Math.max(1.0, 1.0 + (Number(this.current.protocol.braking_multiplier || 1.0) - 1.0) * 0.25);
            }
            return Number(this.current.protocol.braking_multiplier ?? 1.0);
        },

        async fetchLiveWeather(notifyChange = false) {
            const apiBase = (typeof ApiClient !== "undefined") ? ApiClient.getApiBase() : "";
            const isStaticDefault = (typeof window !== "undefined" && (window.location.hostname.includes("github.io") || window.location.protocol === "file:")) && !apiBase;
            let data = null;

            if (!isStaticDefault) {
                try {
                    const url = apiBase ? `${apiBase}/api/weather/edomex-norte/` : "/api/weather/edomex-norte/";
                    const r = await fetch(url);
                    if (r.ok) {
                        data = await r.json();
                    }
                } catch (e) {}
            }

            if (!data) {
                try {
                    const omUrl = "https://api.open-meteo.com/v1/forecast?latitude=19.6500&longitude=-99.2100&current=temperature_2m,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_gusts_10m&timezone=America%2FMexico_City";
                    const r = await fetch(omUrl);
                    if (r.ok) {
                        const raw = await r.json();
                        const cur = raw.current || {};
                        const classified = this.classifyRawWeather(
                            Math.round((Number(cur.temperature_2m ?? 20)) * 10) / 10,
                            Math.round(Number(cur.relative_humidity_2m ?? 52)),
                            Math.round((Number(cur.wind_speed_10m ?? 12)) * 10) / 10,
                            Math.round((Number(cur.wind_gusts_10m ?? 18)) * 10) / 10,
                            Math.round((Number(cur.precipitation ?? 0)) * 100) / 100,
                            Number(cur.weather_code ?? 2)
                        );
                        data = {
                            ...classified,
                            city: "Ciudad de Ámbaro",
                            location: "Ciudad de Ámbaro · Clima Norte del Estado de México (Cuautitlán · Tlalnepantla · Ecatepec · Zumpango)",
                            source: "Open-Meteo En Vivo (Cd. de Ámbaro · EdoMex Norte)"
                        };
                    }
                } catch (e) {}
            }

            if (!data) {
                // Modelo climatológico local calibrado al Norte del Estado de México según hora real de Centro de México (Ciudad de Ámbaro)
                const mx = NetworkStore.getMexicoNowParts();
                const hour = mx.hour + mx.minute / 60;
                const isRainSeason = mx.month >= 5 && mx.month <= 10;
                const tempC = Math.round((17.0 + 7.5 * Math.sin(((hour - 9.0) / 24.0) * 2 * Math.PI) - (isRainSeason ? 0 : 1.5)) * 10) / 10;
                const hum = (isRainSeason && hour >= 15 && hour <= 20.5) ? 78 : (hour < 8 || hour > 18 ? 68 : 48);
                const precip = (isRainSeason && hour >= 16 && hour <= 19.5) ? 1.4 : 0.0;
                const wind = 11.0 + (hour >= 14 && hour <= 18 ? 6.0 : 0.0);
                const gusts = wind + 8.0;
                const wmo = precip > 0 ? 61 : (hour <= 7 && hum >= 75 ? 45 : 2);
                const classified = this.classifyRawWeather(tempC, hum, wind, gusts, precip, wmo);
                data = {
                    ...classified,
                    city: "Ciudad de Ámbaro",
                    location: "Ciudad de Ámbaro · Clima Norte del Estado de México (Cuautitlán · Tlalnepantla · Ecatepec · Zumpango)",
                    source: "Modelo Climatológico Cd. de Ámbaro (EdoMex Norte)"
                };
            }

            this.applyWeatherState(data, notifyChange);
        },

        applyScenario(key) {
            const tpl = this.SCENARIOS[key] || this.SCENARIOS.clear;
            this.applyWeatherState({
                ...tpl,
                city: "Ciudad de Ámbaro",
                location: "Ciudad de Ámbaro · Clima Norte del Estado de México (Cuautitlán · Tlalnepantla · Ecatepec · Zumpango)"
            }, true);
        },

        applyWeatherState(state, notify = true) {
            const prevKey = this.current?.condition_key;
            this.current = {
                ...state,
                icon: state.icon || this.iconForCondition(state.condition_key)
            };
            this.renderWeatherUI();

            if (notify || (prevKey && prevKey !== this.current.condition_key) || (!prevKey && this.current.condition_key !== "clear")) {
                RealtimeAlertEngine.syncWeatherAlert(this.current);
            }
            this.lastNotifiedKey = this.current.condition_key;
        },

        renderWeatherUI() {
            if (!this.current) return;
            const w = this.current;
            const p = w.protocol || {};
            const pill = document.getElementById("topbarWeatherPill");
            const pillCond = document.getElementById("topbarWeatherCondition");
            const pillTemp = document.getElementById("topbarWeatherTemp");
            if (pill && pillCond && pillTemp) {
                const surfPct = Math.round((p.surface_speed_factor ?? 1.0) * 100);
                pillCond.textContent = surfPct < 100 ? `ÁMBARO · VEL ${surfPct}%` : "CD. ÁMBARO · NOMINAL";
                pillTemp.textContent = `${w.icon} ${w.temp_c}°C`;
                pill.className = `topbar-weather-pill ${p.severity === "critical" ? "weather-crit" : (p.severity === "warning" ? "weather-warn" : "")}`;
            }

            const card = document.getElementById("weatherEdomexCard");
            if (card) {
                card.className = `weather-edomex-card severity-${p.severity || "info"}`;
            }
            const iconEl = document.getElementById("weatherMainIcon");
            const tempEl = document.getElementById("weatherMainTemp");
            const badgeEl = document.getElementById("weatherCondBadge");
            const hwEl = document.getElementById("weatherHumidityWind");
            const prEl = document.getElementById("weatherPrecipMeta");
            const protEl = document.getElementById("weatherProtocolText");

            if (iconEl) iconEl.textContent = w.icon;
            if (tempEl) tempEl.textContent = `${w.temp_c}°C`;
            if (badgeEl) badgeEl.textContent = w.condition_label;
            if (hwEl) hwEl.textContent = `Hum: ${w.humidity_pct}% · Viento: ${w.wind_kmh} km/h (rachas ${w.wind_gusts_kmh})`;
            if (prEl) prEl.textContent = `Lluvia: ${w.precipitation_mm} mm/h · ${w.source || "Ciudad de Ámbaro (Norte EdoMex)"}`;
            if (protEl) {
                const sPct = Math.round((p.surface_speed_factor ?? 1) * 100);
                const ePct = Math.round((p.elevated_speed_factor ?? 1) * 100);
                const bPct = Math.round((p.braking_multiplier ?? 1) * 100);
                protEl.textContent = `${p.action_label} — Sup ${sPct}% · Elev ${ePct}% · Distancia de frenado ${bPct}%. ${p.action_description || ""}`;
            }
        },

        start() {
            this.fetchLiveWeather(false);
            if (this.pollTimer) clearInterval(this.pollTimer);
            this.pollTimer = setInterval(() => this.fetchLiveWeather(false), 300000);
        }
    };

    const RealtimeAlertEngine = {
        autoEnabled: true,
        nextEventTimer: null,
        lifecycleTimer: null,
        CATEGORY_LABELS: {
            signaling: "Señalización CBTC / Pilotaje Automático",
            power: "Subestación Rectificadora 750 VCC",
            rolling_stock: "Material Rodante / Puertas de Andén (PSD)",
            weather: "Meteorología EdoMex Norte / Frenado y Drenaje",
            civil: "Inspección de Vía / Obra Civil",
            crowding: "Saturación de Andén / Despacho en Vacío"
        },

        getDefaultTtlSeconds(alert) {
            if (!alert || alert.category === "weather") return null;
            const explicit = Number(alert.auto_resolve_seconds);
            if (Number.isFinite(explicit) && explicit > 0) return explicit;
            const sev = String(alert.severity || "warning").toLowerCase();
            if (sev === "critical") return 90;
            if (sev === "info") return 45;
            return 65;
        },

        ensureAllAlertsHaveTtl(staggerInitial = false) {
            const nowMs = Date.now();
            let activeNonWeatherIdx = 0;
            for (const a of (NetworkStore.alerts || [])) {
                if (!a.originalSeverity) a.originalSeverity = a.severity;
                if (!a.createdAtMs) a.createdAtMs = nowMs;
                if (a.is_active && a.category !== "weather" && !(Number.isFinite(Number(a.ttlSec)) && Number(a.ttlSec) > 0)) {
                    const baseTtl = this.getDefaultTtlSeconds(a) || 65;
                    a.ttlSec = staggerInitial ? (baseTtl + activeNonWeatherIdx * 10) : baseTtl;
                    activeNonWeatherIdx++;
                }
            }
        },

        getRemainingSec(alert) {
            if (!alert || !alert.is_active || !alert.ttlSec || !alert.createdAtMs) return null;
            return Math.max(0, Math.ceil(alert.ttlSec - (Date.now() - alert.createdAtMs) / 1000));
        },

        start() {
            const mx = NetworkStore.getMexicoNowParts();
            NetworkStore.operationalTimeSec = mx.totalSec;
            this.ensureAllAlertsHaveTtl(true);
            this.recomputeLineSpeedFactors();
            this.scheduleNextRandomEvent();
            if (this.lifecycleTimer) clearInterval(this.lifecycleTimer);
            this.lifecycleTimer = setInterval(() => this.tickLifecycle(), 1000);
        },

        toggleAutoGeneration() {
            this.autoEnabled = !this.autoEnabled;
            if (this.autoEnabled) {
                this.scheduleNextRandomEvent();
            } else if (this.nextEventTimer) {
                clearTimeout(this.nextEventTimer);
                this.nextEventTimer = null;
            }
            return this.autoEnabled;
        },

        scheduleNextRandomEvent() {
            if (this.nextEventTimer) clearTimeout(this.nextEventTimer);
            if (!this.autoEnabled) return;
            const delayMs = 22000 + Math.floor(Math.random() * 28000); // Entre 22s y 50s reales
            this.nextEventTimer = setTimeout(() => {
                if (this.autoEnabled) {
                    this.generateRandomAlert(false);
                    this.scheduleNextRandomEvent();
                }
            }, delayMs);
        },

        generateRandomAlert(manualTrigger = false) {
            const activeAutoNonWeather = NetworkStore.alerts.filter(
                a => a.is_active && a.category !== "weather" && a.isRealtimeAuto
            );
            if (!manualTrigger && activeAutoNonWeather.length >= 5) {
                const oldest = activeAutoNonWeather[activeAutoNonWeather.length - 1];
                if (oldest) {
                    oldest.is_active = false;
                    oldest.severity = "resolved";
                    ControlCenterUI.appendTickerEvent(
                        oldest.line_code || "PCCO",
                        oldest.line_color || "#30D158",
                        `Restablecida: ${oldest.title}`
                    );
                }
            }

            const operationalLines = NetworkStore.lines.filter(l => l.status !== "suspended" && Array.isArray(l.stops) && l.stops.length >= 2);
            const chosenLine = operationalLines.length > 0
                ? operationalLines[Math.floor(Math.random() * operationalLines.length)]
                : NetworkStore.lines[0];
            if (!chosenLine) return null;

            const stops = chosenLine.stops || [];
            const chosenStop = stops.length > 0 ? stops[Math.floor(Math.random() * stops.length)] : null;
            const stObj = chosenStop ? (NetworkStore.stationsById.get(chosenStop.station_id) || null) : null;
            const stName = stObj ? stObj.name : (chosenStop?.station_name || "Tramo Central");

            const mx = NetworkStore.getMexicoNowParts();
            // Eventos estrictamente aleatorios de operación (NUNCA de clima: el clima lo gobierna WeatherEngine)
            const pool = [
                {
                    category: "signaling",
                    severity: "warning",
                    title: `Línea ${chosenLine.code} (${stName}): Ajuste de cantonamiento CBTC / baliza`,
                    description: `Regulación automática de intervalo en ${stName}. Marcha controlada por PCCO para mantener separación segura.`,
                    speed_factor: Math.round((0.68 + Math.random() * 0.16) * 100) / 100,
                    delay_seconds: 25 + Math.floor(Math.random() * 35),
                    ttlSec: 55 + Math.floor(Math.random() * 65)
                },
                {
                    category: "rolling_stock",
                    severity: "warning",
                    title: `Línea ${chosenLine.code} (${stName}): Revisión de puertas PSD y enclavamiento`,
                    description: `Verificación de sensor de andén en ${stName}. Frenado anticipado y reducción de velocidad en ingreso a estación.`,
                    speed_factor: Math.round((0.72 + Math.random() * 0.14) * 100) / 100,
                    delay_seconds: 20 + Math.floor(Math.random() * 30),
                    ttlSec: 50 + Math.floor(Math.random() * 55)
                },
                {
                    category: "power",
                    severity: "critical",
                    title: `Línea ${chosenLine.code} (${stName}): Oscilación en Subestación 750 VCC`,
                    description: `Conmutación de alimentador eléctrico en zona ${stName}. Convoyes en marcha de seguridad con frenado limitado.`,
                    speed_factor: Math.round((0.45 + Math.random() * 0.18) * 100) / 100,
                    delay_seconds: 70 + Math.floor(Math.random() * 50),
                    ttlSec: 45 + Math.floor(Math.random() * 55)
                },
                {
                    category: "civil",
                    severity: "info",
                    title: `Línea ${chosenLine.code} (${stName}): Inspección preventiva de aparato de vía`,
                    description: `Brigada técnica verificando geometría de vía y agujas en ${stName}. Precaución temporal.`,
                    speed_factor: Math.round((0.82 + Math.random() * 0.10) * 100) / 100,
                    delay_seconds: 15 + Math.floor(Math.random() * 20),
                    ttlSec: 50 + Math.floor(Math.random() * 60)
                }
            ];

            if (mx.isPeak || Math.random() < 0.45) {
                pool.push({
                    category: "crowding",
                    severity: "warning",
                    title: `Línea ${chosenLine.code} (${stName}): Alta afluencia · Despacho en vacío`,
                    description: `Saturación detectada en andenes de ${stName} (${mx.timeStr} hrs). Regulación de frecuencia activa.`,
                    speed_factor: Math.round((0.76 + Math.random() * 0.12) * 100) / 100,
                    delay_seconds: 25 + Math.floor(Math.random() * 30),
                    ttlSec: 60 + Math.floor(Math.random() * 60)
                });
            }

            const picked = pool[Math.floor(Math.random() * pool.length)];
            const alertObj = {
                id: `rt-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
                title: picked.title,
                description: picked.description,
                severity: picked.severity,
                originalSeverity: picked.severity,
                category: picked.category,
                category_label: this.CATEGORY_LABELS[picked.category] || "Operación PCCO",
                line_id: chosenLine.id,
                line_code: chosenLine.code,
                line_color: chosenLine.color,
                station_id: stObj ? stObj.id : null,
                station_name: stName,
                speed_factor: picked.speed_factor,
                delay_seconds: picked.delay_seconds,
                is_active: true,
                created_at: mx.timeStr,
                createdAtMs: Date.now(),
                ttlSec: picked.ttlSec,
                isRealtimeAuto: true
            };

            NetworkStore.alerts.unshift(alertObj);
            if (NetworkStore.alerts.length > 45) {
                NetworkStore.alerts.length = 45;
            }
            this.recomputeLineSpeedFactors();
            ControlCenterUI.renderAlertsPanel();
            this.renderMapBeacons();
            ControlCenterUI.appendTickerEvent(chosenLine.code, chosenLine.color, `${picked.title} (Vel. ${Math.round(picked.speed_factor * 100)}%)`);
            showToast(`⚡ Alerta en vivo: ${picked.title}`);
            return alertObj;
        },

        syncWeatherAlert(weatherState) {
            if (!weatherState || !weatherState.protocol) return;
            const p = weatherState.protocol;
            const mx = NetworkStore.getMexicoNowParts();

            // Resolver cualquier alerta climática previa activa
            for (const a of NetworkStore.alerts) {
                if (a.category === "weather" && a.is_active) {
                    a.is_active = false;
                    a.severity = "resolved";
                }
            }

            if (weatherState.condition_key === "clear") {
                this.recomputeLineSpeedFactors();
                ControlCenterUI.renderAlertsPanel();
                this.renderMapBeacons();
                ControlCenterUI.appendTickerEvent("CLIMA", "#30D158", `Ciudad de Ámbaro (Norte EdoMex): ${weatherState.condition_label} (${weatherState.temp_c}°C) — Frenado y velocidad normalizados al 100%.`);
                showToast(`⛅ Clima Cd. de Ámbaro despejado (${weatherState.temp_c}°C) — Operación al 100%`);
                return;
            }

            const surfPct = Math.round((p.surface_speed_factor ?? 1.0) * 100);
            const elevPct = Math.round((p.elevated_speed_factor ?? 1.0) * 100);
            const brakePct = Math.round((p.braking_multiplier ?? 1.0) * 100);
            const exposedLine = NetworkStore.lines.find(l => l.network_type === "bus_articulado" || l.code === "A" || l.code === "14") || NetworkStore.lines[0];

            const weatherAlert = {
                id: `weather-${Date.now()}`,
                title: `Clima Cd. Ámbaro (${weatherState.condition_label}): Frenado ${brakePct}% · Sup ${surfPct}% / Elev ${elevPct}%`,
                description: `${p.action_label}. Temp ${weatherState.temp_c}°C, Hum ${weatherState.humidity_pct}%, Viento ${weatherState.wind_kmh} km/h, Lluvia ${weatherState.precipitation_mm} mm/h. ${p.action_description}`,
                severity: p.severity || "warning",
                originalSeverity: p.severity || "warning",
                category: "weather",
                category_label: this.CATEGORY_LABELS.weather,
                line_id: exposedLine ? exposedLine.id : null,
                line_code: exposedLine ? exposedLine.code : null,
                line_color: exposedLine ? exposedLine.color : "#0284C7",
                station_id: null,
                station_name: "Ciudad de Ámbaro (Norte EdoMex)",
                speed_factor: Math.min(p.surface_speed_factor ?? 1, p.elevated_speed_factor ?? 1),
                delay_seconds: Math.round((1 - Math.min(p.surface_speed_factor ?? 1, p.elevated_speed_factor ?? 1)) * 90),
                is_active: true,
                created_at: mx.timeStr,
                createdAtMs: Date.now(),
                ttlSec: null,
                isRealtimeAuto: false
            };

            NetworkStore.alerts.unshift(weatherAlert);
            this.recomputeLineSpeedFactors();
            ControlCenterUI.renderAlertsPanel();
            this.renderMapBeacons();
            ControlCenterUI.appendTickerEvent("CLIMA", "#0284C7", `${weatherState.icon} ${weatherAlert.title}`);
            showToast(`${weatherState.icon} Protocolo Climático Cd. Ámbaro: ${p.action_label}`);
        },

        tickLifecycle() {
            this.ensureAllAlertsHaveTtl(false);
            let changed = false;
            const nowMs = Date.now();
            for (const a of NetworkStore.alerts) {
                if (a.is_active && a.ttlSec && a.createdAtMs) {
                    const elapsedSec = (nowMs - a.createdAtMs) / 1000;
                    if (elapsedSec >= a.ttlSec) {
                        a.is_active = false;
                        a.severity = "resolved";
                        a.resolvedAtMs = nowMs;
                        changed = true;
                        ControlCenterUI.appendTickerEvent(
                            a.line_code || "PCCO",
                            "#30D158",
                            `✓ Resuelta automáticamente: ${a.title}`
                        );
                        showToast(`✓ Incidencia resuelta automáticamente: ${a.title}`);
                        if (/^\d+$/.test(String(a.id))) {
                            ApiClient.post(`/api/alerts/${encodeURIComponent(a.id)}/toggle/`, { force_resolve: true }).catch(() => {});
                        }
                    }
                }
            }
            if (changed) {
                this.recomputeLineSpeedFactors();
                this.renderMapBeacons();
            }
            ControlCenterUI.renderAlertsPanel();
        },

        formatAgeText(alert) {
            if (!alert || !alert.createdAtMs) return "";
            const sec = Math.max(0, Math.floor((Date.now() - alert.createdAtMs) / 1000));
            if (sec < 60) return `hace ${sec}s`;
            const min = Math.floor(sec / 60);
            return `hace ${min}m ${sec % 60}s`;
        },

        getPhaseLabel(alert) {
            if (!alert.is_active) return "RESUELTA";
            if (alert.category === "weather") return "CLIMA ACTIVO";
            if (!alert.createdAtMs) return "ACTIVA";
            const sec = Math.floor((Date.now() - alert.createdAtMs) / 1000);
            if (sec < 15) return "DETECTADA";
            if (alert.ttlSec && sec > alert.ttlSec * 0.65) return "RESTABLECIENDO";
            return "BRIGADA EN SITIO";
        },

        recomputeLineSpeedFactors() {
            for (const ln of NetworkStore.lines) {
                const lineAlerts = NetworkStore.alerts.filter(a => a.is_active && a.line_code === ln.code);
                ln.effective_speed_factor = lineAlerts.reduce((minF, a) => Math.min(minF, Number(a.speed_factor ?? 1.0)), 1.0);
                ln.extra_delay_seconds = lineAlerts.reduce((sumD, a) => sumD + Number(a.delay_seconds ?? 0), 0);
                ln.active_alerts_count = lineAlerts.length;
            }
        },

        renderMapBeacons() {
            const g = document.getElementById("svgLayerAlertBeacons");
            if (!g) return;
            let html = "";
            const seenStations = new Set();
            for (const a of NetworkStore.alerts) {
                if (!a.is_active || !a.station_id || seenStations.has(a.station_id)) continue;
                const st = NetworkStore.stationsById.get(Number(a.station_id));
                if (!st) continue;
                seenStations.add(a.station_id);
                const sp = SchematicMapEngine.logicalToSvgCoords(st.x, st.y);
                const color = a.severity === "critical" ? "#EF4444" : (a.category === "weather" ? "#0284C7" : "#F59E0B");
                html += `
                    <g pointer-events="none">
                        <circle class="svg-alert-beacon-pulse" cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="18"
                            fill="none" stroke="${color}" stroke-width="2.8" />
                        <circle cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="13.5"
                            fill="none" stroke="${color}" stroke-width="1.6" stroke-dasharray="4 3" opacity="0.85" />
                    </g>
                `;
            }
            g.innerHTML = html;
        }
    };

    // =========================================================================
    // UTILIDADES Y ARRANQUE PRINCIPAL
    // =========================================================================
    async function refreshNetworkDataAndRender(rebuildFleet = false) {
        await NetworkStore.fetchAll();
        if (rebuildFleet) {
            TrainSimulationEngine.buildFleet();
        }
        SchematicMapEngine.renderAll();
        if (NetworkStore.viewMode === "geo") {
            GeoMapEngine.renderGeoNetwork();
        }
        ControlCenterUI.renderLinesDirectory();
        ControlCenterUI.renderAlertsPanel();
        ControlCenterUI.renderMetricsTab();
        if (typeof VisualEditorTools !== "undefined" && typeof VisualEditorTools.initActiveLinePicker === "function") {
            VisualEditorTools.initActiveLinePicker();
        }
        if (typeof ControlCenterUI.populateEditorSelects === "function") {
            ControlCenterUI.populateEditorSelects();
        }
    }

    function animateInspectorCard(el) {
        if (window.Motion && typeof window.Motion.animate === "function") {
            window.Motion.animate(
                el,
                { opacity: [0.3, 1], transform: ["translateY(6px)", "translateY(0px)"] },
                { duration: 0.22, easing: [0.165, 0.84, 0.44, 1] }
            );
        }
    }

    let lastRenderedClockStr = "";
    function updateClockUI() {
        const mx = NetworkStore.getMexicoNowParts();
        NetworkStore.operationalTimeSec = mx.totalSec;
        if (mx.timeStr === lastRenderedClockStr) return;
        lastRenderedClockStr = mx.timeStr;
        const el = document.getElementById("operationalClock");
        if (el) {
            el.textContent = mx.timeStr;
        }
        const metaEl = document.getElementById("mexicoClockMeta");
        if (metaEl) {
            metaEl.textContent = `CD. DE ÁMBARO · ${mx.dateShort} · CST`;
        }
    }

    function formatSecondsToHHMMSS(totalSec) {
        const s = Math.floor(totalSec) % 86400;
        const hh = String(Math.floor(s / 3600)).padStart(2, "0");
        const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
        const ss = String(s % 60).padStart(2, "0");
        return `${hh}:${mm}:${ss}`;
    }

    function showToast(msg) {
        const container = document.getElementById("toastContainer");
        if (!container) return;
        const item = document.createElement("div");
        item.className = "toast-msg";
        item.textContent = msg;
        container.appendChild(item);
        if (window.Motion && typeof window.Motion.animate === "function") {
            window.Motion.animate(
                item,
                { opacity: [0, 1], transform: ["translateY(10px)", "translateY(0px)"] },
                { duration: 0.2 }
            );
        }
        setTimeout(() => item.remove(), 3600);
    }

    function escapeHtml(str) {
        return String(str ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    const ThemeManager = {
        STORAGE_KEY: "simma_theme_v1",

        getCurrentTheme() {
            const attr = document.documentElement.getAttribute("data-theme");
            return attr === "dark" ? "dark" : "light";
        },

        syncToggleButton(theme) {
            const btn = document.getElementById("btnThemeToggle");
            const iconEl = document.getElementById("themeToggleIcon");
            const labelEl = document.getElementById("themeToggleLabel");
            const metaTheme = document.getElementById("metaThemeColor");
            const isDark = theme === "dark";
            if (btn) {
                btn.setAttribute("aria-pressed", String(isDark));
                btn.title = isDark ? "Modo Oscuro activo (clic para cambiar a Claro)" : "Modo Claro activo (clic para cambiar a Oscuro)";
            }
            if (labelEl) {
                labelEl.textContent = isDark ? "Oscuro" : "Claro";
            }
            if (iconEl) {
                iconEl.innerHTML = isDark
                    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>`
                    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
            }
            if (metaTheme) {
                metaTheme.setAttribute("content", isDark ? "#0B0D12" : "#F2F2F7");
            }
        },

        applyTheme(theme, { persist = true, animate = true } = {}) {
            const nextTheme = theme === "dark" ? "dark" : "light";
            const html = document.documentElement;
            if (animate) {
                html.classList.add("theme-transitioning");
                clearTimeout(this._transitionTimer);
                this._transitionTimer = setTimeout(() => {
                    html.classList.remove("theme-transitioning");
                }, 260);
            }
            html.setAttribute("data-theme", nextTheme);
            if (persist) {
                try {
                    localStorage.setItem(this.STORAGE_KEY, nextTheme);
                } catch (e) {}
            }
            this.syncToggleButton(nextTheme);
            if (typeof GeoMapEngine !== "undefined" && typeof GeoMapEngine.syncThemeTiles === "function") {
                GeoMapEngine.syncThemeTiles(nextTheme);
            }
            if (NetworkStore.viewMode === "techboard" && typeof TechBoardController !== "undefined") {
                TechBoardController.render();
            }
        },

        toggle() {
            const next = this.getCurrentTheme() === "dark" ? "light" : "dark";
            this.applyTheme(next, { persist: true, animate: true });
        },

        init() {
            this.syncToggleButton(this.getCurrentTheme());
            if (window.matchMedia) {
                const mq = window.matchMedia("(prefers-color-scheme: dark)");
                const onSystemChange = (e) => {
                    try {
                        if (!localStorage.getItem(this.STORAGE_KEY)) {
                            this.applyTheme(e.matches ? "dark" : "light", { persist: false, animate: true });
                        }
                    } catch (err) {}
                };
                if (typeof mq.addEventListener === "function") {
                    mq.addEventListener("change", onSystemChange);
                }
            }
        }
    };

    const DemandAndDispatchEngine = {
        scenario: "auto",
        autoDispatchEnabled: true,
        latestMetricsByLine: new Map(),
        tickTimer: null,

        getActiveScenarioProfile() {
            const mx = NetworkStore.getMexicoNowParts();
            let key = this.scenario || "auto";
            let mult = 1.0;
            let label = "Valle Operativo";

            if (key === "auto") {
                const hr = mx.hour;
                if (hr >= 6 && hr < 10) {
                    key = "morning_peak";
                    mult = 1.24;
                    label = `Punta Mañana (${mx.timeStr})`;
                } else if (hr >= 17 && hr < 21) {
                    key = "evening_peak";
                    mult = 1.26;
                    label = `Punta Tarde (${mx.timeStr})`;
                } else if (hr >= 10 && hr < 17) {
                    key = "midday";
                    mult = 0.84;
                    label = `Valle Mediodía (${mx.timeStr})`;
                } else {
                    key = "night";
                    mult = 0.62;
                    label = `Nocturno (${mx.timeStr})`;
                }
            } else if (key === "morning_peak") {
                mult = 1.24;
                label = "Punta Mañana (Periferia → Centro)";
            } else if (key === "evening_peak") {
                mult = 1.26;
                label = "Punta Tarde (Centro → Periferia)";
            } else if (key === "midday") {
                mult = 0.80;
                label = "Valle Mediodía";
            } else if (key === "surge") {
                mult = 1.38;
                label = "Sobredemanda / Evento Masivo";
            }

            return { key, mult, label };
        },

        computeLineSnapshot(ln, profile) {
            const code = String(ln.code);
            const isConst = ln.status === "construction" || ln.status === "suspended" || (ln.operational_stations_count || 0) < 2;
            const baseFreq = Math.max(60, Number(ln.frequency_seconds || 180));
            const opSt = Math.max(2, Number(ln.operational_stations_count || (ln.stops || []).length || 20));
            const baseFleet = code === "A" ? 24 : Math.max(4, Math.round((opSt * 42) / baseFreq));
            const extraCount = TrainSimulationEngine.getExtraTrainCount(code);
            const scaleFactor = (baseFleet + extraCount) / baseFleet;
            const effectiveFreqSec = Math.max(55, Math.round(baseFreq / scaleFactor));

            const unitCap = ln.unit_capacity || (ln.network_type === "bus_articulado" ? 240 : (code === "A" ? 1650 : 1260));
            const baseCapPphpd = ln.hourly_capacity_pphpd || Math.round((3600 / baseFreq) * unitCap);
            const effectiveCapacityPphpd = Math.max(1, Math.round(baseCapPphpd * scaleFactor));

            if (isConst) {
                return {
                    lineCode: code,
                    demandPphpd: 0,
                    baseCapPphpd,
                    effectiveCapacityPphpd,
                    baseOccupancyPct: 0,
                    liveOccupancyPct: 0,
                    effectiveFreqSec,
                    recommendedExtraTrains: 0,
                    hotspotStation: null
                };
            }

            let baseDemandPphpd = Number(ln.peak_hour_pphpd || 0);
            if (!baseDemandPphpd) {
                const dailyPax = ((Number(ln.annual_ridership_millions || 120)) * 1_000_000) / 300;
                const dirSplit = Number(ln.dir_split || 0.58);
                const mlsRatio = (ln.is_circular || code === "A") ? 0.42 : 0.72;
                baseDemandPphpd = Math.round(dailyPax * 0.125 * dirSplit * mlsRatio);
            }

            // Acentuar carga direccional en líneas radiales periferia↔centro durante horas punta
            let roleBoost = 1.0;
            const role = String(ln.zone_role || "");
            if ((profile.key === "morning_peak" || profile.key === "evening_peak") && role.includes("Periferia ↔")) {
                roleBoost = 1.08;
            } else if (profile.key === "surge" && (role.includes("Anillo") || role.includes("Núcleo CBD"))) {
                roleBoost = 1.07;
            }

            const demandPphpd = Math.round(baseDemandPphpd * profile.mult * roleBoost);
            const baseOccupancyPct = Math.round((demandPphpd / Math.max(1, baseCapPphpd)) * 100);
            const liveOccupancyPct = Math.round((demandPphpd / Math.max(1, effectiveCapacityPphpd)) * 100);

            let recommendedExtraTrains = 0;
            if (liveOccupancyPct >= 95) {
                const targetCap = effectiveCapacityPphpd * 0.85;
                const neededRatio = Math.max(0, (demandPphpd / Math.max(1, targetCap)) - 1.0);
                recommendedExtraTrains = Math.max(1, Math.min(8 - extraCount, Math.ceil((baseFleet + extraCount) * neededRatio)));
            }

            let hotspotStation = null;
            for (const sp of (ln.stops || [])) {
                if (sp.segment_status !== "operational") continue;
                const st = NetworkStore.stationsById.get(sp.station_id);
                if (st && (st.is_transfer || !hotspotStation)) {
                    hotspotStation = st;
                    if (st.is_transfer) break;
                }
            }

            return {
                lineCode: code,
                demandPphpd,
                baseCapPphpd,
                effectiveCapacityPphpd,
                baseOccupancyPct,
                liveOccupancyPct,
                effectiveFreqSec,
                recommendedExtraTrains,
                hotspotStation
            };
        },

        evaluateAllLines({ triggerAlerts = true, autoDispatch = true } = {}) {
            const profile = this.getActiveScenarioProfile();
            const mx = NetworkStore.getMexicoNowParts();
            let alertsChanged = false;
            let totalDispatched = 0;
            let totalRecalled = 0;

            for (const ln of NetworkStore.lines) {
                let snap = this.computeLineSnapshot(ln, profile);
                this.latestMetricsByLine.set(ln.code, snap);

                // Actualizar ocupación visual de trenes en circulación de esa línea
                for (const tr of TrainSimulationEngine.trains) {
                    if (tr.lineCode === ln.code && !tr.isReinforcement) {
                        tr.occupancyPct = Math.min(100, Math.max(20, snap.liveOccupancyPct));
                    }
                }

                if (snap.liveOccupancyPct >= 95 && snap.recommendedExtraTrains > 0) {
                    const existingCrowding = NetworkStore.alerts.find(
                        a => a.is_active && a.category === "crowding" && a.line_code === ln.code && String(a.id).startsWith("crowd-")
                    );

                    if (triggerAlerts && !existingCrowding) {
                        const stObj = snap.hotspotStation;
                        const stName = stObj ? stObj.name : ln.route_title;
                        const isCrit = snap.liveOccupancyPct >= 106;
                        const alertObj = {
                            id: `crowd-${ln.code}-${Date.now()}`,
                            title: `Línea ${ln.code} (${stName}): Exceso de pasajeros (${snap.liveOccupancyPct}%)`,
                            description: `Demanda ${snap.demandPphpd.toLocaleString("es-MX")} pax/h supera capacidad (${snap.effectiveCapacityPphpd.toLocaleString("es-MX")} pax/h). Requiere +${snap.recommendedExtraTrains} unidades.`,
                            severity: isCrit ? "critical" : "warning",
                            originalSeverity: isCrit ? "critical" : "warning",
                            category: "crowding",
                            category_label: RealtimeAlertEngine.CATEGORY_LABELS.crowding,
                            line_id: ln.id,
                            line_code: ln.code,
                            line_color: ln.color,
                            station_id: stObj ? stObj.id : null,
                            station_name: stName,
                            recommended_extra_trains: snap.recommendedExtraTrains,
                            speed_factor: isCrit ? 0.80 : 0.90,
                            delay_seconds: isCrit ? 32 : 16,
                            is_active: true,
                            created_at: mx.timeStr,
                            createdAtMs: Date.now(),
                            ttlSec: 95,
                            isRealtimeAuto: true
                        };
                        NetworkStore.alerts.unshift(alertObj);
                        if (NetworkStore.alerts.length > 48) NetworkStore.alerts.length = 48;
                        alertsChanged = true;
                        ControlCenterUI.appendTickerEvent(ln.code, ln.color, `Saturación ${snap.liveOccupancyPct}% en ${stName}`);
                    }

                    if (autoDispatch && this.autoDispatchEnabled) {
                        const added = TrainSimulationEngine.dispatchExtraTrains(ln.code, snap.recommendedExtraTrains, { rebuildDom: false });
                        if (added > 0) {
                            totalDispatched += added;
                            snap = this.computeLineSnapshot(ln, profile);
                            this.latestMetricsByLine.set(ln.code, snap);
                            for (const a of NetworkStore.alerts) {
                                if (a.is_active && a.category === "crowding" && a.line_code === ln.code) {
                                    a.is_active = false;
                                    a.severity = "resolved";
                                    alertsChanged = true;
                                }
                            }
                            const unitWord = ln.network_type === "bus_articulado" ? "autobuses BRT" : "trenes";
                            ControlCenterUI.appendTickerEvent(
                                ln.code,
                                ln.color,
                                `Refuerzo enviado: +${added} ${unitWord} (${snap.liveOccupancyPct}% ocupación · cada ${snap.effectiveFreqSec}s)`
                            );
                        }
                    }
                } else if (snap.liveOccupancyPct < 62 && TrainSimulationEngine.getExtraTrainCount(ln.code) > 0) {
                    const rem = TrainSimulationEngine.recallExtraTrains(ln.code, 1, { rebuildDom: false });
                    if (rem > 0) {
                        totalRecalled += rem;
                        snap = this.computeLineSnapshot(ln, profile);
                        this.latestMetricsByLine.set(ln.code, snap);
                    }
                }
            }

            if (totalDispatched > 0 || totalRecalled > 0) {
                SchematicMapEngine.buildTrainNodes();
                if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
            }
            if (alertsChanged) {
                RealtimeAlertEngine.recomputeLineSpeedFactors();
                ControlCenterUI.renderAlertsPanel();
                RealtimeAlertEngine.renderMapBeacons();
            }
            ControlCenterUI.renderMetricsTab();
            return { totalDispatched, totalRecalled };
        },

        async dispatchForLine(lineCode, count = 2, stationId = null) {
            const ln = NetworkStore.linesByCode.get(String(lineCode));
            if (!ln) return;
            const added = TrainSimulationEngine.dispatchExtraTrains(ln.code, count, { rebuildDom: true });
            const res = await ApiClient.post(`/api/lines/${encodeURIComponent(ln.code)}/dispatch/`, {
                extra_trains: Math.max(1, added || count),
                station_id: stationId,
                scenario: this.scenario,
                resolve_crowding: true
            });

            for (const a of NetworkStore.alerts) {
                if (a.is_active && a.category === "crowding" && a.line_code === ln.code) {
                    a.is_active = false;
                    a.severity = "resolved";
                }
            }
            this.evaluateAllLines({ triggerAlerts: false, autoDispatch: false });
            RealtimeAlertEngine.recomputeLineSpeedFactors();
            ControlCenterUI.renderAlertsPanel();
            RealtimeAlertEngine.renderMapBeacons();

            const snap = this.latestMetricsByLine.get(ln.code);
            const unitWord = ln.network_type === "bus_articulado" ? "unidades BRT" : "trenes";
            const msgMode = res.server ? "" : " (local)";
            showToast(`🚆 +${added || count} ${unitWord} de refuerzo enviados a Línea ${ln.code} · Ocupación ${snap ? snap.liveOccupancyPct : "--"}%${msgMode}`);
        },

        recallForLine(lineCode) {
            const removed = TrainSimulationEngine.recallExtraTrains(lineCode, null, { rebuildDom: true });
            if (removed > 0) {
                this.evaluateAllLines({ triggerAlerts: false, autoDispatch: false });
                showToast(`↩ ${removed} unidad(es) de refuerzo de Línea ${lineCode} regresaron a cocheras`);
            }
        },

        async dispatchAllNeeded() {
            let totalSent = 0;
            let linesBoosted = 0;
            const profile = this.getActiveScenarioProfile();
            for (const ln of NetworkStore.lines) {
                const snap = this.computeLineSnapshot(ln, profile);
                if (snap.recommendedExtraTrains > 0) {
                    const added = TrainSimulationEngine.dispatchExtraTrains(ln.code, snap.recommendedExtraTrains, { rebuildDom: false });
                    if (added > 0) {
                        totalSent += added;
                        linesBoosted++;
                        for (const a of NetworkStore.alerts) {
                            if (a.is_active && a.category === "crowding" && a.line_code === ln.code) {
                                a.is_active = false;
                                a.severity = "resolved";
                            }
                        }
                    }
                }
            }
            await ApiClient.post("/api/demand/auto-dispatch/", {
                scenario: this.scenario,
                dispatch: true
            });
            if (totalSent > 0) {
                SchematicMapEngine.buildTrainNodes();
                if (NetworkStore.viewMode === "geo") GeoMapEngine.renderGeoNetwork();
                this.evaluateAllLines({ triggerAlerts: false, autoDispatch: false });
                RealtimeAlertEngine.recomputeLineSpeedFactors();
                ControlCenterUI.renderAlertsPanel();
                RealtimeAlertEngine.renderMapBeacons();
                showToast(`🚆 Despacho masivo PCCO: +${totalSent} unidades enviadas a ${linesBoosted} línea(s) saturadas`);
            } else {
                showToast("✓ Todas las líneas operan dentro de capacidad segura (<95%)");
            }
        },

        setScenario(nextScenario) {
            this.scenario = nextScenario || "auto";
            const { totalDispatched } = this.evaluateAllLines({ triggerAlerts: true, autoDispatch: this.autoDispatchEnabled });
            const profile = this.getActiveScenarioProfile();
            showToast(
                totalDispatched > 0
                    ? `📊 Escenario ${profile.label}: +${totalDispatched} trenes de refuerzo enviados por demanda`
                    : `📊 Escenario ${profile.label} aplicado`
            );
        },

        toggleAutoDispatch() {
            this.autoDispatchEnabled = !this.autoDispatchEnabled;
            if (this.autoDispatchEnabled) {
                this.evaluateAllLines({ triggerAlerts: true, autoDispatch: true });
            }
            return this.autoDispatchEnabled;
        },

        start() {
            this.evaluateAllLines({ triggerAlerts: true, autoDispatch: this.autoDispatchEnabled });
            if (this.tickTimer) clearInterval(this.tickTimer);
            this.tickTimer = setInterval(() => {
                this.evaluateAllLines({ triggerAlerts: true, autoDispatch: this.autoDispatchEnabled });
            }, 8000);
        }
    };

    async function bootstrap() {
        try {
            ThemeManager.init();
            updateClockUI();
            setInterval(updateClockUI, 250);
            await NetworkStore.fetchAll();
            TrainSimulationEngine.buildFleet();
            SchematicMapEngine.init();
            SchematicMapEngine.renderAll();
            ControlCenterUI.init();
            ApiClient.initBadgeClickHandler();
            VisualEditorTools.initActiveLinePicker();
            RealtimeAlertEngine.start();
            WeatherEngine.start();
            DemandAndDispatchEngine.start();
            requestAnimationFrame((t) => TrainSimulationEngine.step(t));
        } catch (err) {
            console.error("Error inicializando SMyT:", err);
            showToast("Error cargando datos de la red. Reintenta recargar la página.");
        }
    }

    if (typeof globalThis !== "undefined" && globalThis.__SIMMA_TEST_HOOKS__) {
        globalThis.__SIMMA_TEST_HOOKS__.NetworkStore = NetworkStore;
        globalThis.__SIMMA_TEST_HOOKS__.ApiClient = ApiClient;
        globalThis.__SIMMA_TEST_HOOKS__.ControlCenterUI = ControlCenterUI;
        globalThis.__SIMMA_TEST_HOOKS__.TrainSimulationEngine = TrainSimulationEngine;
        globalThis.__SIMMA_TEST_HOOKS__.SchematicMapEngine = SchematicMapEngine;
        globalThis.__SIMMA_TEST_HOOKS__.GeoMapEngine = GeoMapEngine;
        globalThis.__SIMMA_TEST_HOOKS__.countLineInfraTransitions = countLineInfraTransitions;
        globalThis.__SIMMA_TEST_HOOKS__.computeLineInfraStretches = computeLineInfraStretches;
    }

    document.addEventListener("DOMContentLoaded", bootstrap);
})();
