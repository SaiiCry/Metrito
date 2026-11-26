"""
Generador de Lámina Técnica Maestra de Rediseño del Sistema de Metro (SIMMA).

Produce un tablero unificado estilo autoridad de transporte (3200 x 2200 px) en:
- SVG vectorial de alta precisión (cartografia/lamina_rediseno_metro.svg)
- PNG rasterizado con supersampling 2x (cartografia/lamina_rediseno_metro.png)
- Lámina HTML interactiva autónoma (cartografia/lamina_rediseno_metro.html)

Incluye los 5 paneles requeridos:
1. Material rodante (dos variantes lado a lado: Metro pesado metálico M-900 y Alta Velocidad/Metro Ligero AL-450)
2. Mapa esquemático de la red (estilo London Tube a 45°/90° con guiños geográficos Barcelona/CDMX)
3. Interfaz en línea rediseñada (Buscador/Planificador, Arribos en Vivo, Estado de Líneas)
4. Plano técnico de estación (andenes, accesos, escaleras, ascensores PMR y conexiones)
5. Arquitectura de línea en estilo dimensional-drawing (monocromo, variables simbólicas, cotas dimH/dimV y 6 cortes constructivos)
"""

from __future__ import annotations

import html
import math
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Tuple

from PIL import Image, ImageDraw, ImageFont

BASE_DIR = Path(__file__).resolve().parent.parent
CARTOGRAFIA_DIR = BASE_DIR / "cartografia"

WIDTH = 3200
HEIGHT = 2200
SUPERSAMPLE = 2

FONT_SANS_REG = r"C:\Windows\Fonts\segoeui.ttf"
FONT_SANS_BOLD = r"C:\Windows\Fonts\segoeuib.ttf"
FONT_SANS_SEMI = r"C:\Windows\Fonts\seguisb.ttf"
FONT_MONO_REG = r"C:\Windows\Fonts\consola.ttf"
FONT_MONO_BOLD = r"C:\Windows\Fonts\consolab.ttf"


def _hex_to_rgba(color: Optional[str], alpha: float = 1.0) -> Optional[Tuple[int, int, int, int]]:
    if not color or color == "none":
        return None
    c = color.strip().lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if len(c) != 6:
        return (17, 17, 17, int(round(alpha * 255)))
    r = int(c[0:2], 16)
    g = int(c[2:4], 16)
    b = int(c[4:6], 16)
    return (r, g, b, int(round(max(0.0, min(1.0, alpha)) * 255)))


class FontCache:
    def __init__(self, scale: int = SUPERSAMPLE):
        self.scale = scale
        self._cache = {}

    def get(self, kind: str, weight: str, size: float) -> ImageFont.FreeTypeFont:
        px = max(8, int(round(size * self.scale)))
        key = (kind, weight, px)
        if key not in self._cache:
            if kind == "mono":
                path = FONT_MONO_BOLD if weight == "bold" else FONT_MONO_REG
            else:
                if weight == "bold":
                    path = FONT_SANS_BOLD
                elif weight == "semi":
                    path = FONT_SANS_SEMI
                else:
                    path = FONT_SANS_REG
            try:
                self._cache[key] = ImageFont.truetype(path, px)
            except OSError:
                self._cache[key] = ImageFont.load_default()
        return self._cache[key]


class BoardCanvas:
    """Lienzo dual: genera SVG vectorial exacto y PNG rasterizado con supersampling."""

    def __init__(self, width: int = WIDTH, height: int = HEIGHT, scale: int = SUPERSAMPLE):
        self.width = width
        self.height = height
        self.scale = scale
        self.svg_parts: List[str] = []
        self.img = Image.new("RGBA", (width * scale, height * scale), (255, 255, 255, 255))
        self.draw = ImageDraw.Draw(self.img, "RGBA")
        self.fonts = FontCache(scale)

    def _s(self, val: float) -> float:
        return val * self.scale

    def _pt(self, x: float, y: float) -> Tuple[float, float]:
        return (x * self.scale, y * self.scale)

    def rect(
        self,
        x: float,
        y: float,
        w: float,
        h: float,
        fill: Optional[str] = "none",
        stroke: Optional[str] = None,
        sw: float = 1.0,
        rx: float = 0.0,
        dash: Optional[Sequence[float]] = None,
        fill_opacity: float = 1.0,
        stroke_opacity: float = 1.0,
    ) -> None:
        attrs = [f'x="{x:.2f}"', f'y="{y:.2f}"', f'width="{w:.2f}"', f'height="{h:.2f}"']
        if rx > 0:
            attrs.append(f'rx="{rx:.2f}"')
        if fill and fill != "none":
            attrs.append(f'fill="{fill}"')
            if fill_opacity < 1.0:
                attrs.append(f'fill-opacity="{fill_opacity:.2f}"')
        else:
            attrs.append('fill="none"')
        if stroke and stroke != "none" and sw > 0:
            attrs.append(f'stroke="{stroke}"')
            attrs.append(f'stroke-width="{sw:.2f}"')
            if stroke_opacity < 1.0:
                attrs.append(f'stroke-opacity="{stroke_opacity:.2f}"')
            if dash:
                attrs.append(f'stroke-dasharray="{" ".join(str(d) for d in dash)}"')
        self.svg_parts.append(f'<rect {" ".join(attrs)}/>')

        x0, y0 = self._s(x), self._s(y)
        x1, y1 = self._s(x + w), self._s(y + h)
        r_px = self._s(rx)
        f_rgba = _hex_to_rgba(fill, fill_opacity)
        s_rgba = _hex_to_rgba(stroke, stroke_opacity) if stroke and sw > 0 else None
        sw_px = max(1, int(round(self._s(sw))))

        if f_rgba is not None:
            if r_px > 0:
                self.draw.rounded_rectangle([x0, y0, x1, y1], radius=r_px, fill=f_rgba)
            else:
                self.draw.rectangle([x0, y0, x1, y1], fill=f_rgba)
        if s_rgba is not None:
            if dash:
                self._draw_dashed_rect(x, y, w, h, s_rgba, sw, dash)
            elif r_px > 0:
                self.draw.rounded_rectangle([x0, y0, x1, y1], radius=r_px, outline=s_rgba, width=sw_px)
            else:
                self.draw.rectangle([x0, y0, x1, y1], outline=s_rgba, width=sw_px)

    def _draw_dashed_rect(self, x: float, y: float, w: float, h: float, rgba, sw: float, dash: Sequence[float]) -> None:
        pts = [(x, y), (x + w, y), (x + w, y + h), (x, y + h), (x, y)]
        for i in range(4):
            self._draw_dashed_segment(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], rgba, sw, dash)

    def _draw_dashed_segment(
        self, x1: float, y1: float, x2: float, y2: float, rgba, sw: float, dash: Sequence[float]
    ) -> None:
        dx = x2 - x1
        dy = y2 - y1
        total = math.hypot(dx, dy)
        if total < 1e-6:
            return
        ux, uy = dx / total, dy / total
        sw_px = max(1, int(round(self._s(sw))))
        pos = 0.0
        idx = 0
        draw_on = True
        while pos < total:
            seg = float(dash[idx % len(dash)])
            nxt = min(total, pos + seg)
            if draw_on:
                self.draw.line(
                    [self._pt(x1 + ux * pos, y1 + uy * pos), self._pt(x1 + ux * nxt, y1 + uy * nxt)],
                    fill=rgba,
                    width=sw_px,
                )
            pos = nxt
            idx += 1
            draw_on = not draw_on

    def line(
        self,
        x1: float,
        y1: float,
        x2: float,
        y2: float,
        stroke: str = "#111111",
        sw: float = 1.0,
        dash: Optional[Sequence[float]] = None,
        cap: str = "butt",
        opacity: float = 1.0,
    ) -> None:
        attrs = [
            f'x1="{x1:.2f}"',
            f'y1="{y1:.2f}"',
            f'x2="{x2:.2f}"',
            f'y2="{y2:.2f}"',
            f'stroke="{stroke}"',
            f'stroke-width="{sw:.2f}"',
            f'stroke-linecap="{cap}"',
        ]
        if opacity < 1.0:
            attrs.append(f'stroke-opacity="{opacity:.2f}"')
        if dash:
            attrs.append(f'stroke-dasharray="{" ".join(str(d) for d in dash)}"')
        self.svg_parts.append(f'<line {" ".join(attrs)}/>')

        rgba = _hex_to_rgba(stroke, opacity)
        if rgba is None:
            return
        if dash:
            self._draw_dashed_segment(x1, y1, x2, y2, rgba, sw, dash)
        else:
            sw_px = max(1, int(round(self._s(sw))))
            self.draw.line([self._pt(x1, y1), self._pt(x2, y2)], fill=rgba, width=sw_px)
            if cap == "round" and sw >= 3.0:
                r_px = self._s(sw / 2.0)
                for px, py in ((x1, y1), (x2, y2)):
                    cx, cy = self._pt(px, py)
                    self.draw.ellipse([cx - r_px, cy - r_px, cx + r_px, cy + r_px], fill=rgba)

    def polyline(
        self,
        pts: Sequence[Tuple[float, float]],
        stroke: str = "#111111",
        sw: float = 1.0,
        fill: str = "none",
        dash: Optional[Sequence[float]] = None,
        join: str = "round",
        cap: str = "round",
        opacity: float = 1.0,
    ) -> None:
        if len(pts) < 2:
            return
        pts_str = " ".join(f"{x:.2f},{y:.2f}" for x, y in pts)
        attrs = [
            f'points="{pts_str}"',
            f'fill="{fill}"',
            f'stroke="{stroke}"',
            f'stroke-width="{sw:.2f}"',
            f'stroke-linejoin="{join}"',
            f'stroke-linecap="{cap}"',
        ]
        if opacity < 1.0:
            attrs.append(f'stroke-opacity="{opacity:.2f}"')
        if dash:
            attrs.append(f'stroke-dasharray="{" ".join(str(d) for d in dash)}"')
        self.svg_parts.append(f'<polyline {" ".join(attrs)}/>')

        rgba = _hex_to_rgba(stroke, opacity)
        if rgba is None:
            return
        if dash:
            for i in range(len(pts) - 1):
                self._draw_dashed_segment(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], rgba, sw, dash)
            return
        sw_px = max(1, int(round(self._s(sw))))
        scaled = [self._pt(x, y) for x, y in pts]
        self.draw.line(scaled, fill=rgba, width=sw_px, joint="curve" if join == "round" else None)
        if cap == "round" and sw >= 2.5:
            r_px = self._s(sw / 2.0)
            for px, py in pts:
                cx, cy = self._pt(px, py)
                self.draw.ellipse([cx - r_px, cy - r_px, cx + r_px, cy + r_px], fill=rgba)

    def polygon(
        self,
        pts: Sequence[Tuple[float, float]],
        fill: Optional[str] = "none",
        stroke: Optional[str] = None,
        sw: float = 1.0,
        fill_opacity: float = 1.0,
    ) -> None:
        if len(pts) < 3:
            return
        pts_str = " ".join(f"{x:.2f},{y:.2f}" for x, y in pts)
        attrs = [f'points="{pts_str}"']
        if fill and fill != "none":
            attrs.append(f'fill="{fill}"')
            if fill_opacity < 1.0:
                attrs.append(f'fill-opacity="{fill_opacity:.2f}"')
        else:
            attrs.append('fill="none"')
        if stroke and stroke != "none" and sw > 0:
            attrs.append(f'stroke="{stroke}"')
            attrs.append(f'stroke-width="{sw:.2f}"')
            attrs.append('stroke-linejoin="round"')
        self.svg_parts.append(f'<polygon {" ".join(attrs)}/>')

        scaled = [self._pt(x, y) for x, y in pts]
        f_rgba = _hex_to_rgba(fill, fill_opacity)
        if f_rgba is not None:
            self.draw.polygon(scaled, fill=f_rgba)
        if stroke and stroke != "none" and sw > 0:
            s_rgba = _hex_to_rgba(stroke, 1.0)
            sw_px = max(1, int(round(self._s(sw))))
            self.draw.line(scaled + [scaled[0]], fill=s_rgba, width=sw_px, joint="curve")

    def circle(
        self,
        cx: float,
        cy: float,
        r: float,
        fill: Optional[str] = "none",
        stroke: Optional[str] = None,
        sw: float = 1.0,
        dash: Optional[Sequence[float]] = None,
        fill_opacity: float = 1.0,
    ) -> None:
        attrs = [f'cx="{cx:.2f}"', f'cy="{cy:.2f}"', f'r="{r:.2f}"']
        if fill and fill != "none":
            attrs.append(f'fill="{fill}"')
            if fill_opacity < 1.0:
                attrs.append(f'fill-opacity="{fill_opacity:.2f}"')
        else:
            attrs.append('fill="none"')
        if stroke and stroke != "none" and sw > 0:
            attrs.append(f'stroke="{stroke}"')
            attrs.append(f'stroke-width="{sw:.2f}"')
            if dash:
                attrs.append(f'stroke-dasharray="{" ".join(str(d) for d in dash)}"')
        self.svg_parts.append(f'<circle {" ".join(attrs)}/>')

        x0, y0 = self._s(cx - r), self._s(cy - r)
        x1, y1 = self._s(cx + r), self._s(cy + r)
        f_rgba = _hex_to_rgba(fill, fill_opacity)
        if f_rgba is not None:
            self.draw.ellipse([x0, y0, x1, y1], fill=f_rgba)
        if stroke and stroke != "none" and sw > 0:
            s_rgba = _hex_to_rgba(stroke, 1.0)
            if dash:
                steps = max(28, int(round(2 * math.pi * r / 4.0)))
                pts = [
                    (cx + r * math.cos(2 * math.pi * i / steps), cy + r * math.sin(2 * math.pi * i / steps))
                    for i in range(steps + 1)
                ]
                for i in range(steps):
                    if i % 2 == 0:
                        self.draw.line(
                            [self._pt(*pts[i]), self._pt(*pts[i + 1])],
                            fill=s_rgba,
                            width=max(1, int(round(self._s(sw)))),
                        )
            else:
                self.draw.ellipse([x0, y0, x1, y1], outline=s_rgba, width=max(1, int(round(self._s(sw)))))

    def rounded_transit_path(
        self,
        pts: Sequence[Tuple[float, float]],
        color: str,
        sw: float = 6.5,
        radius: float = 16.0,
        dash: Optional[Sequence[float]] = None,
        outline: Optional[str] = None,
    ) -> None:
        """Traza una polilínea octilineal con codos suaves estilo London Tube."""
        if len(pts) < 2:
            return
        if len(pts) == 2 or radius <= 0:
            if outline:
                self.polyline(pts, stroke=outline, sw=sw + 3.0, cap="round", join="round")
            self.polyline(pts, stroke=color, sw=sw, dash=dash, cap="round", join="round")
            return

        # Construir puntos discretizados en cada esquina redondeada para paridad SVG + PNG
        dense_pts: List[Tuple[float, float]] = [pts[0]]
        svg_d: List[str] = [f"M {pts[0][0]:.2f} {pts[0][1]:.2f}"]
        for i in range(1, len(pts) - 1):
            p0 = pts[i - 1]
            p1 = pts[i]
            p2 = pts[i + 1]
            v1x, v1y = p0[0] - p1[0], p0[1] - p1[1]
            v2x, v2y = p2[0] - p1[0], p2[1] - p1[1]
            l1 = math.hypot(v1x, v1y)
            l2 = math.hypot(v2x, v2y)
            if l1 < 1e-4 or l2 < 1e-4:
                dense_pts.append(p1)
                svg_d.append(f"L {p1[0]:.2f} {p1[1]:.2f}")
                continue
            r_use = min(radius, l1 * 0.42, l2 * 0.42)
            a = (p1[0] + v1x / l1 * r_use, p1[1] + v1y / l1 * r_use)
            b = (p1[0] + v2x / l2 * r_use, p1[1] + v2y / l2 * r_use)
            svg_d.append(f"L {a[0]:.2f} {a[1]:.2f}")
            svg_d.append(f"Q {p1[0]:.2f} {p1[1]:.2f} {b[0]:.2f} {b[1]:.2f}")
            for step in range(9):
                t = step / 8.0
                mt = 1.0 - t
                qx = mt * mt * a[0] + 2 * mt * t * p1[0] + t * t * b[0]
                qy = mt * mt * a[1] + 2 * mt * t * p1[1] + t * t * b[1]
                dense_pts.append((qx, qy))
        dense_pts.append(pts[-1])
        svg_d.append(f"L {pts[-1][0]:.2f} {pts[-1][1]:.2f}")
        d_str = " ".join(svg_d)

        if outline:
            self.svg_parts.append(
                f'<path d="{d_str}" fill="none" stroke="{outline}" stroke-width="{sw + 3.0:.2f}" stroke-linecap="round" stroke-linejoin="round"/>'
            )
            self._draw_dense_polyline_pil(dense_pts, outline, sw + 3.0, None)

        dash_attr = f' stroke-dasharray="{" ".join(str(d) for d in dash)}"' if dash else ""
        self.svg_parts.append(
            f'<path d="{d_str}" fill="none" stroke="{color}" stroke-width="{sw:.2f}" stroke-linecap="round" stroke-linejoin="round"{dash_attr}/>'
        )
        self._draw_dense_polyline_pil(dense_pts, color, sw, dash)

    def _draw_dense_polyline_pil(
        self, pts: Sequence[Tuple[float, float]], color: str, sw: float, dash: Optional[Sequence[float]]
    ) -> None:
        rgba = _hex_to_rgba(color, 1.0)
        if rgba is None:
            return
        if dash:
            for i in range(len(pts) - 1):
                self._draw_dashed_segment(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], rgba, sw, dash)
            return
        sw_px = max(1, int(round(self._s(sw))))
        scaled = [self._pt(x, y) for x, y in pts]
        self.draw.line(scaled, fill=rgba, width=sw_px, joint="curve")
        r_px = self._s(sw / 2.0)
        for px, py in (pts[0], pts[-1]):
            cx, cy = self._pt(px, py)
            self.draw.ellipse([cx - r_px, cy - r_px, cx + r_px, cy + r_px], fill=rgba)

    def hatch_rect(self, x: float, y: float, w: float, h: float, spacing: float = 9.0, stroke: str = "#CBD5E1", sw: float = 0.8) -> None:
        """Achurado arquitectónico a 45 grados dentro de un rectángulo."""
        if w <= 0 or h <= 0:
            return
        start = -h
        end = w + h
        d = 0.0
        while start + d <= end:
            s = start + d
            # Segmento de (x + s, y + h) hacia arriba-derecha con pendiente -1: X(t) = x + s + t, Y(t) = y + h - t
            t_min = max(0.0, -s)
            t_max = min(h, w - s)
            if t_max > t_min:
                x1 = x + s + t_min
                y1 = y + h - t_min
                x2 = x + s + t_max
                y2 = y + h - t_max
                self.line(x1, y1, x2, y2, stroke=stroke, sw=sw)
            d += spacing

    def text(
        self,
        x: float,
        y: float,
        s: str,
        size: float = 12.0,
        color: str = "#111111",
        font_kind: str = "sans",
        weight: str = "normal",
        anchor: str = "start",
        v_center: bool = False,
    ) -> None:
        escaped = html.escape(s)
        font_family = (
            "'SF Mono', Consolas, 'Cascadia Code', monospace"
            if font_kind == "mono"
            else "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
        )
        fw = "700" if weight == "bold" else ("600" if weight == "semi" else "400")
        dom_base = ' dominant-baseline="central"' if v_center else ""
        self.svg_parts.append(
            f'<text x="{x:.2f}" y="{y:.2f}" fill="{color}" font-family="{font_family}" '
            f'font-size="{size:.2f}" font-weight="{fw}" text-anchor="{anchor}"{dom_base}>{escaped}</text>'
        )

        font = self.fonts.get(font_kind, weight, size)
        rgba = _hex_to_rgba(color, 1.0)
        pil_anchor = {"start": "ls", "middle": "ms", "end": "rs"}.get(anchor, "ls")
        if v_center:
            pil_anchor = {"start": "lm", "middle": "mm", "end": "rm"}.get(anchor, "lm")
        self.draw.text(self._pt(x, y), s, font=font, fill=rgba, anchor=pil_anchor)

    def pill(
        self,
        cx: float,
        cy: float,
        w: float,
        h: float,
        label: str,
        fill: str = "#0055A4",
        text_color: str = "#FFFFFF",
        stroke: Optional[str] = None,
        sw: float = 1.2,
        font_size: float = 10.5,
        font_kind: str = "sans",
    ) -> None:
        self.rect(cx - w / 2, cy - h / 2, w, h, fill=fill, stroke=stroke, sw=sw, rx=h / 2)
        self.text(cx, cy, label, size=font_size, color=text_color, font_kind=font_kind, weight="bold", anchor="middle", v_center=True)

    # --- Primitivas estilo enesozturk/dimensional-drawing ---
    def dim_h(
        self,
        x1: float,
        x2: float,
        y: float,
        label: str,
        ext_y1: Optional[float] = None,
        ext_y2: Optional[float] = None,
        color: str = "#767676",
        font_size: float = 9.5,
    ) -> None:
        if x2 < x1:
            x1, x2 = x2, x1
        if ext_y1 is not None:
            self.line(x1, ext_y1, x1, y + (4 if y >= ext_y1 else -4), stroke=color, sw=0.7)
        if ext_y2 is not None:
            self.line(x2, ext_y2, x2, y + (4 if y >= ext_y2 else -4), stroke=color, sw=0.7)
        self.line(x1, y, x2, y, stroke=color, sw=0.85)
        # Flechas técnicas finas
        self.polygon([(x1, y), (x1 + 5.5, y - 2.3), (x1 + 5.5, y + 2.3)], fill=color)
        self.polygon([(x2, y), (x2 - 5.5, y - 2.3), (x2 - 5.5, y + 2.3)], fill=color)
        mx = (x1 + x2) / 2.0
        bw = max(24.0, len(label) * (font_size * 0.62) + 8.0)
        self.rect(mx - bw / 2.0, y - 7.5, bw, 15.0, fill="#FFFFFF")
        self.text(mx, y, label, size=font_size, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    def dim_v(
        self,
        y1: float,
        y2: float,
        x: float,
        label: str,
        ext_x1: Optional[float] = None,
        ext_x2: Optional[float] = None,
        color: str = "#767676",
        font_size: float = 9.5,
        side: str = "right",
    ) -> None:
        if y2 < y1:
            y1, y2 = y2, y1
        if ext_x1 is not None:
            self.line(ext_x1, y1, x + (4 if x >= ext_x1 else -4), y1, stroke=color, sw=0.7)
        if ext_x2 is not None:
            self.line(ext_x2, y2, x + (4 if x >= ext_x2 else -4), y2, stroke=color, sw=0.7)
        self.line(x, y1, x, y2, stroke=color, sw=0.85)
        self.polygon([(x, y1), (x - 2.3, y1 + 5.5), (x + 2.3, y1 + 5.5)], fill=color)
        self.polygon([(x, y2), (x - 2.3, y2 - 5.5), (x + 2.3, y2 - 5.5)], fill=color)
        my = (y1 + y2) / 2.0
        bw = max(22.0, len(label) * (font_size * 0.62) + 7.0)
        tx = x + 6.0 if side == "right" else x - 6.0
        anchor = "start" if side == "right" else "end"
        bx = tx - 2.0 if side == "right" else tx - bw + 2.0
        self.rect(bx, my - 7.0, bw, 14.0, fill="#FFFFFF", fill_opacity=0.92)
        self.text(tx, my, label, size=font_size, color="#111111", font_kind="mono", weight="bold", anchor=anchor, v_center=True)

    def callout(
        self,
        px: float,
        py: float,
        kx: float,
        ky: float,
        tx: float,
        label: str,
        align: str = "start",
        color: str = "#444444",
        font_size: float = 8.8,
    ) -> None:
        self.polyline([(px, py), (kx, ky), (tx, ky)], stroke=color, sw=0.8, join="miter", cap="butt")
        self.circle(px, py, 2.2, fill="#111111")
        pad = 4.0 if align == "start" else -4.0
        self.text(tx + pad, ky, label, size=font_size, color="#111111", font_kind="mono", weight="normal", anchor=align, v_center=True)

    def detail_ref(self, cx: float, cy: float, r: float, lx: float, ly: float, label: str, align: str = "start") -> None:
        self.circle(cx, cy, r, fill="none", stroke="#111111", sw=1.0, dash=[4, 3])
        ang = math.atan2(ly - cy, lx - cx)
        sx = cx + r * math.cos(ang)
        sy = cy + r * math.sin(ang)
        self.polyline([(sx, sy), (lx, ly)], stroke="#444444", sw=0.85)
        self.text(lx + (4 if align == "start" else -4), ly, label, size=8.5, color="#111111", font_kind="mono", weight="bold", anchor=align, v_center=True)

    def save(self, svg_path: Path, png_path: Path) -> None:
        svg_doc = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {self.width} {self.height}" '
            f'width="{self.width}" height="{self.height}">\n'
            + "\n".join(self.svg_parts)
            + "\n</svg>\n"
        )
        svg_path.write_text(svg_doc, encoding="utf-8")

        final_img = self.img.resize((self.width, self.height), Image.Resampling.LANCZOS).convert("RGB")
        final_img.save(png_path, format="PNG", optimize=True)


# =============================================================================
# CONSTRUCCIÓN DE LOS 5 PANELES SOBRE EL TABLERO MAESTRO
# =============================================================================

def draw_panel_frame(c: BoardCanvas, x: float, y: float, w: float, h: float, code: str, title: str, subtitle: str) -> None:
    c.rect(x, y, w, h, fill="#FFFFFF", stroke="#111111", sw=1.6)
    c.rect(x, y, w, 38, fill="#F1F5F9", stroke="#111111", sw=1.2)
    c.rect(x + 12, y + 8, 66, 22, fill="#111111", rx=2)
    c.text(x + 45, y + 19, code, size=10.5, color="#FFFFFF", font_kind="mono", weight="bold", anchor="middle", v_center=True)
    c.text(x + 90, y + 19, title, size=13.5, color="#0F172A", font_kind="sans", weight="bold", anchor="start", v_center=True)
    c.text(x + w - 14, y + 19, subtitle, size=10.0, color="#475569", font_kind="mono", weight="normal", anchor="end", v_center=True)


def draw_outer_cad_frame(c: BoardCanvas) -> None:
    # Fondo y cuadrícula sutil
    c.rect(0, 0, WIDTH, HEIGHT, fill="#F8FAFC")
    for gx in range(56, WIDTH - 56, 80):
        c.line(gx, 36, gx, HEIGHT - 36, stroke="#E2E8F0", sw=0.55)
    for gy in range(36, HEIGHT - 36, 80):
        c.line(36, gy, WIDTH - 36, gy, stroke="#E2E8F0", sw=0.55)

    # Marco normativo ISO
    c.rect(20, 20, WIDTH - 40, HEIGHT - 40, fill="none", stroke="#111111", sw=2.0)
    c.rect(36, 36, WIDTH - 72, HEIGHT - 72, fill="none", stroke="#475569", sw=0.8)

    cols = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"]
    col_w = (WIDTH - 72) / len(cols)
    for idx, lbl in enumerate(cols):
        cx = 36 + (idx + 0.5) * col_w
        c.text(cx, 28, lbl, size=9.5, color="#475569", font_kind="mono", weight="bold", anchor="middle", v_center=True)
        c.text(cx, HEIGHT - 28, lbl, size=9.5, color="#475569", font_kind="mono", weight="bold", anchor="middle", v_center=True)
        if idx > 0:
            lx = 36 + idx * col_w
            c.line(lx, 20, lx, 36, stroke="#475569", sw=0.8)
            c.line(lx, HEIGHT - 36, lx, HEIGHT - 20, stroke="#475569", sw=0.8)

    rows = ["A", "B", "C", "D", "E", "F", "G", "H"]
    row_h = (HEIGHT - 72) / len(rows)
    for idx, lbl in enumerate(rows):
        cy = 36 + (idx + 0.5) * row_h
        c.text(28, cy, lbl, size=9.5, color="#475569", font_kind="mono", weight="bold", anchor="middle", v_center=True)
        c.text(WIDTH - 28, cy, lbl, size=9.5, color="#475569", font_kind="mono", weight="bold", anchor="middle", v_center=True)
        if idx > 0:
            ly = 36 + idx * row_h
            c.line(20, ly, 36, ly, stroke="#475569", sw=0.8)
            c.line(WIDTH - 36, ly, WIDTH - 20, ly, stroke="#475569", sw=0.8)

    # Cajetín principal superior (Title Block)
    c.rect(56, 50, WIDTH - 112, 94, fill="#FFFFFF", stroke="#111111", sw=1.8)
    # Emblema geométrico SIMMA
    c.rect(72, 65, 64, 64, fill="#111111", rx=10)
    c.circle(104, 97, 21, fill="none", stroke="#FFFFFF", sw=3.2)
    c.line(78, 97, 130, 97, stroke="#0055A4", sw=5.5)
    c.line(82, 97, 126, 97, stroke="#FFFFFF", sw=2.2)

    c.text(154, 79, "SIMMA · AUTORIDAD METROPOLITANA DE TRANSPORTE", size=12.5, color="#0055A4", font_kind="mono", weight="bold")
    c.text(154, 108, "LÁMINA MAESTRA DE REDISEÑO VISUAL, RED ESQUEMÁTICA E INGENIERÍA", size=21.5, color="#0F172A", font_kind="sans", weight="bold")
    c.text(154, 131, "SISTEMA INTEGRADO FICTICIO · ESTÉTICA DE DIBUJO TÉCNICO · MATERIAL RODANTE · INTERFAZ DIGITAL · PLANTA DE ESTACIÓN · ARQUITECTURA DIMENSIONAL", size=10.5, color="#475569", font_kind="mono")

    # Bloque normativo derecho
    bx = WIDTH - 640
    c.line(bx, 50, bx, 144, stroke="#111111", sw=1.4)
    c.line(bx, 97, WIDTH - 56, 97, stroke="#111111", sw=1.0)
    c.line(bx + 290, 50, bx + 290, 144, stroke="#111111", sw=1.0)
    c.text(bx + 14, 68, "DOCUMENTO / LÁMINA", size=9.0, color="#64748B", font_kind="mono", weight="bold")
    c.text(bx + 14, 86, "SIMMA-TD-2026-01", size=12.5, color="#111111", font_kind="mono", weight="bold")
    c.text(bx + 304, 68, "ESTÁNDAR GRÁFICO", size=9.0, color="#64748B", font_kind="mono", weight="bold")
    c.text(bx + 304, 86, "ISO-128 / DIM-DRAWING", size=12.0, color="#111111", font_kind="mono", weight="bold")
    c.text(bx + 14, 114, "RED DE REFERENCIA", size=9.0, color="#64748B", font_kind="mono", weight="bold")
    c.text(bx + 14, 133, "11 LÍNEAS · 45°/90°", size=12.0, color="#111111", font_kind="mono", weight="bold")
    c.text(bx + 304, 114, "UNIDADES / ESCALA", size=9.0, color="#64748B", font_kind="mono", weight="bold")
    c.text(bx + 304, 133, "MM / METROS · S/E", size=12.0, color="#111111", font_kind="mono", weight="bold")


# -----------------------------------------------------------------------------
# PANEL 01: TRENES REDISEÑADOS LADO A LADO
# -----------------------------------------------------------------------------

def draw_panel_trains(c: BoardCanvas) -> None:
    px, py, pw, ph = 56, 164, 1464, 550
    draw_panel_frame(c, px, py, pw, ph, "PANEL 01", "MATERIAL RODANTE REDISEÑADO (DOS VARIANTES LADO A LADO)", "MAT-ROD-01 / MAT-ROD-02")

    mid_x = px + pw / 2
    c.line(mid_x, py + 50, mid_x, py + ph - 16, stroke="#CBD5E1", sw=1.0, dash=[5, 4])

    # === VARIANTE A: METRO PESADO METÁLICO (SERIE M-900) ===
    ax = px + 22
    ay = py + 54
    c.text(ax, ay + 12, "VARIANTE A · SERIE M-900 (METRO PESADO · CAJA METÁLICA)", size=12.0, color="#0F172A", font_kind="sans", weight="bold")
    c.text(ax, ay + 29, "Cuerpo en acero inoxidable cepillado, banda horizontal continua de ventanas y 4 puertas encastradas", size=9.8, color="#475569", font_kind="sans")

    # Alzado lateral M-900
    ty = ay + 74
    tx = ax + 24
    tw = 490
    th = 104
    # Riel y nivel de andén
    c.line(tx - 16, ty + th + 24, tx + tw + 16, ty + th + 24, stroke="#111111", sw=1.8)
    c.line(tx - 16, ty + th + 28, tx + tw + 16, ty + th + 28, stroke="#94A3B8", sw=1.0, dash=[6, 4])
    # Equipos HVAC en techo
    for hx in (tx + 95, tx + 245, tx + 380):
        c.rect(hx, ty - 7, 56, 7, fill="#CBD5E1", stroke="#111111", sw=1.1, rx=2)
    # Pantógrafo compacto / captador superior
    c.polyline([(tx + 48, ty), (tx + 62, ty - 14), (tx + 82, ty - 14)], stroke="#111111", sw=1.3)
    c.line(tx + 54, ty - 14, tx + 92, ty - 14, stroke="#111111", sw=1.8)

    # Caja metálica del coche
    c.rect(tx, ty, tw, th, fill="#E2E8F0", stroke="#111111", sw=1.8, rx=8)
    # Franja metálica inferior cepillada y filete de línea
    c.rect(tx + 2, ty + 74, tw - 4, 24, fill="#CBD5E1")
    c.line(tx + 2, ty + 74, tx + tw - 2, ty + 74, stroke="#0055A4", sw=3.2)
    c.line(tx + 2, ty + 20, tx + tw - 2, ty + 20, stroke="#94A3B8", sw=0.8)

    # BANDA HORIZONTAL CONTINUA DE VENTANAS (característica clave)
    c.rect(tx + 4, ty + 26, tw - 8, 36, fill="#1E293B", stroke="#0F172A", sw=1.2, rx=3)
    # Parabrisas frontal integrado en la banda
    c.rect(tx + 4, ty + 27, 26, 34, fill="#0F172A", rx=2)
    c.line(tx + 8, ty + 31, tx + 20, ty + 48, stroke="#475569", sw=1.0)
    # Reflejo sutil continuo en banda
    c.line(tx + 36, ty + 32, tx + tw - 12, ty + 32, stroke="#475569", sw=1.0)

    # 4 puertas correderas encastradas dentro de la caja metálica
    door_xs = [tx + 68, tx + 178, tx + 292, tx + 402]
    for idx, dx in enumerate(door_xs):
        c.rect(dx, ty + 23, 44, 79, fill="none", stroke="#334155", sw=1.2, rx=2)
        c.line(dx + 22, ty + 23, dx + 22, ty + 102, stroke="#0F172A", sw=1.0)
        # Ventana integrada perfectamente al ras de la banda continua
        c.rect(dx + 4, ty + 29, 15, 30, fill="#334155", stroke="#64748B", sw=0.7, rx=1.5)
        c.rect(dx + 25, ty + 29, 15, 30, fill="#334155", stroke="#64748B", sw=0.7, rx=1.5)
        c.text(dx + 22, ty + 88, f"P{idx + 1}", size=7.8, color="#334155", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    # Ventanas entre puertas (misma altura y alineación de banda continua)
    for wx in (tx + 120, tx + 230, tx + 344):
        c.rect(wx, ty + 29, 50, 30, fill="#334155", stroke="#64748B", sw=0.7, rx=1.5)
    c.rect(tx + 452, ty + 29, 32, 30, fill="#334155", stroke="#64748B", sw=0.7, rx=1.5)

    # Bogies B1 y B2 + ruedas + patín colector
    for b_idx, bx in enumerate((tx + 82, tx + 360)):
        c.rect(bx - 30, ty + th, 60, 13, fill="#475569", stroke="#111111", sw=1.1, rx=2)
        for wx in (bx - 18, bx + 18):
            c.circle(wx, ty + th + 15, 9.5, fill="#94A3B8", stroke="#111111", sw=1.3)
            c.circle(wx, ty + th + 15, 3.5, fill="#111111")
        c.text(bx, ty + th + 35, f"B{b_idx + 1}", size=8.0, color="#475569", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    # Vista frontal ortogonal M-900 a la derecha del alzado
    fx = tx + tw + 34
    fw = 112
    c.rect(fx, ty, fw, th, fill="#E2E8F0", stroke="#111111", sw=1.8, rx=12)
    c.rect(fx + 10, ty + 10, fw - 20, 12, fill="#111111", rx=2)
    c.text(fx + fw / 2, ty + 16, "L1 · PUERTO", size=7.2, color="#38BDF8", font_kind="mono", weight="bold", anchor="middle", v_center=True)
    # Banda de parabrisas frontal continua
    c.rect(fx + 6, ty + 26, fw - 12, 36, fill="#1E293B", stroke="#111111", sw=1.2, rx=4)
    c.line(fx + fw / 2, ty + 26, fx + fw / 2, ty + 62, stroke="#475569", sw=1.0)
    # Faros LED y filete azul
    c.line(fx + 4, ty + 74, fx + fw - 4, ty + 74, stroke="#0055A4", sw=3.2)
    c.rect(fx + 12, ty + 82, 18, 7, fill="#FFFFFF", stroke="#111111", sw=0.9, rx=2)
    c.rect(fx + fw - 30, ty + 82, 18, 7, fill="#FFFFFF", stroke="#111111", sw=0.9, rx=2)
    # Acoplador Scharfenberg y bogie frontal
    c.rect(fx + fw / 2 - 11, ty + th - 6, 22, 12, fill="#334155", stroke="#111111", sw=1.0)
    c.line(fx - 12, ty + th + 24, fx + fw + 12, ty + th + 24, stroke="#111111", sw=1.6)
    c.rect(fx + 18, ty + th + 1, 14, 23, fill="#64748B", stroke="#111111", sw=1.0)
    c.rect(fx + fw - 32, ty + th + 1, 14, 23, fill="#64748B", stroke="#111111", sw=1.0)

    # Cotas dimensionales M-900
    c.dim_h(tx, tx + tw, ty - 28, "L1 = 21 600 mm", ty, ty)
    c.dim_h(tx + 82, tx + 360, ty + th + 48, "Lp = 14 800", ty + th + 24, ty + th + 24)
    c.dim_v(ty, ty + th + 24, fx + fw + 16, "H1 = 3650", fx + fw, fx + fw + 12)
    c.dim_h(fx, fx + fw, ty - 28, "W1 = 2850", ty, ty)

    # Ficha técnica M-900
    c.rect(ax, py + 312, 688, 174, fill="#F8FAFC", stroke="#CBD5E1", sw=1.0, rx=4)
    c.text(ax + 14, py + 332, "ESPECIFICACIÓN TÉCNICA · METRO PESADO SERIE M-900", size=10.0, color="#111111", font_kind="mono", weight="bold")
    specs_a = [
        ("CARROCERÍA", "Aluminio / Acero inoxidable cepillado · Estructura monocasco"),
        ("ACRISTALAMIENTO", "Banda horizontal continua rasante · Vidrio laminar acústico"),
        ("PUERTAS / FLUJO", "4 puertas/costado · Paso Dw = 1400 mm · Altura piso Hf = 1120 mm"),
        ("TRACCIÓN / VEL.", "CBTC GoA4 · 1500 V CC · Vmax = 90 km/h · Acel. 1.3 m/s²"),
        ("CAPACIDAD", "6 coches · 1 480 pax (4 pax/m²) · Climatización HVAC techo"),
    ]
    for idx, (k, v) in enumerate(specs_a):
        ry = py + 356 + idx * 24
        c.text(ax + 14, ry, k, size=9.0, color="#475569", font_kind="mono", weight="bold")
        c.text(ax + 146, ry, v, size=9.6, color="#0F172A", font_kind="sans")

    # === VARIANTE B: ALTA VELOCIDAD / METRO LIGERO AERODINÁMICO (SERIE AL-450) ===
    bx0 = mid_x + 22
    c.text(bx0, ay + 12, "VARIANTE B · SERIE AL-450 (ALTA VELOCIDAD / METRO LIGERO AERODINÁMICO)", size=12.0, color="#0F172A", font_kind="sans", weight="bold")
    c.text(bx0, ay + 29, "Morro parabólico estilizado (θn = 24°), carenado continuo de bogies, articulación Jacobs y banda panorámica", size=9.8, color="#475569", font_kind="sans")

    bx = bx0 + 14
    bw = 468
    bh = 98
    by = ty + 6
    c.line(bx - 12, by + bh + 24, bx + bw + 14, by + bh + 24, stroke="#111111", sw=1.8)
    c.line(bx - 12, by + bh + 28, bx + bw + 14, by + bh + 28, stroke="#94A3B8", sw=1.0, dash=[6, 4])

    # Pantógrafo monobrazo aerodinámico de alta velocidad
    c.polyline([(bx + 252, by), (bx + 278, by - 17), (bx + 248, by - 25)], stroke="#111111", sw=1.4)
    c.line(bx + 232, by - 25, bx + 266, by - 25, stroke="#111111", sw=2.0)

    # Perfil aerodinámico estilizado (coche delantero + segmento articulado)
    nose_poly = [
        (bx - 6, by + bh - 8),
        (bx + 4, by + bh - 26),
        (bx + 44, by + 26),
        (bx + 94, by + 2),
        (bx + bw, by + 2),
        (bx + bw, by + bh),
        (bx + 4, by + bh),
    ]
    c.polygon(nose_poly, fill="#F1F5F9", stroke="#111111", sw=1.8)
    # Carenado inferior continuo ocultando parcialmente bogies
    c.rect(bx + 18, by + bh - 20, bw - 20, 20, fill="#CBD5E1", stroke="#111111", sw=1.0)
    # Filete rojo/carmín expreso aerodinámico
    c.polyline([(bx + 6, by + bh - 22), (bx + 70, by + 68), (bx + bw - 2, by + 68)], stroke="#E11D48", sw=3.2)

    # Cabina + Banda panorámica aerodinámica
    cab_glass = [
        (bx + 20, by + 54),
        (bx + 54, by + 26),
        (bx + 104, by + 26),
        (bx + 104, by + 56),
    ]
    c.polygon(cab_glass, fill="#0F172A", stroke="#111111", sw=1.1)
    c.rect(bx + 108, by + 26, bw - 116, 30, fill="#1E293B", stroke="#0F172A", sw=1.1, rx=3)
    c.line(bx + 114, by + 31, bx + bw - 16, by + 31, stroke="#64748B", sw=1.0)

    # Articulación tipo Jacobs central
    c.rect(bx + 258, by + 4, 14, bh - 4, fill="#475569", stroke="#111111", sw=1.1)
    # Puertas aerodinámicas
    for idx, dx in enumerate((bx + 146, bx + 318, bx + 404)):
        c.rect(dx, by + 23, 38, 72, fill="none", stroke="#334155", sw=1.1, rx=2)
        c.rect(dx + 4, by + 28, 30, 26, fill="#334155", stroke="#64748B", sw=0.7, rx=2)
        c.text(dx + 19, by + 82, f"A{idx + 1}", size=7.6, color="#334155", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    # Bogies parcialmente carenados (incluido bogie Jacobs bajo articulación)
    for b_idx, b_cx in enumerate((bx + 94, bx + 265, bx + 414)):
        c.rect(b_cx - 26, by + bh - 2, 52, 12, fill="#334155", stroke="#111111", sw=1.0, rx=3)
        for wx in (b_cx - 15, b_cx + 15):
            c.circle(wx, by + bh + 15, 8.5, fill="#94A3B8", stroke="#111111", sw=1.2)
            c.circle(wx, by + bh + 15, 3.0, fill="#111111")

    # Vista frontal aerodinámica AL-450
    fx2 = bx + bw + 26
    fw2 = 104
    # Contorno ojival estilizado
    front_b = [
        (fx2 + 12, by + bh),
        (fx2 + 2, by + 56),
        (fx2 + 16, by + 12),
        (fx2 + 32, by + 2),
        (fx2 + fw2 - 32, by + 2),
        (fx2 + fw2 - 16, by + 12),
        (fx2 + fw2 - 2, by + 56),
        (fx2 + fw2 - 12, by + bh),
    ]
    c.polygon(front_b, fill="#F1F5F9", stroke="#111111", sw=1.8)
    # Parabrisas envolvente en V
    c.polygon(
        [
            (fx2 + 16, by + 22),
            (fx2 + fw2 - 16, by + 22),
            (fx2 + fw2 - 10, by + 52),
            (fx2 + fw2 / 2, by + 58),
            (fx2 + 10, by + 52),
        ],
        fill="#0F172A",
        stroke="#111111",
        sw=1.2,
    )
    c.text(fx2 + fw2 / 2, by + 13, "EXPRESO", size=7.2, color="#E11D48", font_kind="mono", weight="bold", anchor="middle", v_center=True)
    c.polyline([(fx2 + 10, by + 68), (fx2 + 34, by + 76), (fx2 + 10, by + 78)], stroke="#E11D48", sw=2.6)
    c.polyline([(fx2 + fw2 - 10, by + 68), (fx2 + fw2 - 34, by + 76), (fx2 + fw2 - 10, by + 78)], stroke="#E11D48", sw=2.6)
    c.line(fx2 - 10, by + bh + 24, fx2 + fw2 + 10, by + bh + 24, stroke="#111111", sw=1.6)
    c.rect(fx2 + 20, by + bh + 1, 13, 22, fill="#64748B", stroke="#111111", sw=1.0)
    c.rect(fx2 + fw2 - 33, by + bh + 1, 13, 22, fill="#64748B", stroke="#111111", sw=1.0)

    # Cotas dimensionales AL-450
    c.dim_h(bx - 6, bx + bw, ty - 28, "L2 = 24 800 mm", by + 26, by + 2)
    c.dim_h(bx - 6, bx + 94, by + bh + 48, "Ln = 3400", by + bh + 24, by + bh + 24)
    c.dim_v(by + 2, by + bh + 24, fx2 + fw2 + 12, "H2 = 3480", fx2 + fw2 - 12, fx2 + fw2 + 8)
    c.dim_h(fx2 + 2, fx2 + fw2 - 2, ty - 28, "W2 = 2650", by + 56, by + 56)

    # Ficha técnica AL-450
    c.rect(bx0, py + 312, 688, 174, fill="#F8FAFC", stroke="#CBD5E1", sw=1.0, rx=4)
    c.text(bx0 + 14, py + 332, "ESPECIFICACIÓN TÉCNICA · ALTA VELOCIDAD / METRO LIGERO AL-450", size=10.0, color="#111111", font_kind="mono", weight="bold")
    specs_b = [
        ("AERODINÁMICA", "Morro parabólico θn = 24° · Cx = 0.28 · Faldones carenados"),
        ("ESTRUCTURA", "Cajas articuladas sobre bogie Jacobs · Aleación Al-Mg"),
        ("SISTEMA ELÉCTRICO", "Bitensión 25 kV CA / 1500 V CC · Pantógrafo monobrazo"),
        ("PRESTACIONES", "Servicio Expreso / Aeropuerto · Vmax = 130 km/h · ETCS N2"),
        ("CONFORT", "Piso semibajo 850 mm · Banda panorámica continua anti-UV"),
    ]
    for idx, (k, v) in enumerate(specs_b):
        ry = py + 356 + idx * 24
        c.text(bx0 + 14, ry, k, size=9.0, color="#475569", font_kind="mono", weight="bold")
        c.text(bx0 + 146, ry, v, size=9.6, color="#0F172A", font_kind="sans")


# -----------------------------------------------------------------------------
# PANEL 03: INTERFAZ DIGITAL EN LÍNEA REDISEÑADA
# -----------------------------------------------------------------------------

def draw_panel_interface(c: BoardCanvas) -> None:
    px, py, pw, ph = 1544, 164, 1600, 550
    draw_panel_frame(c, px, py, pw, ph, "PANEL 03", "INTERFAZ EN LÍNEA REDISEÑADA (PANTALLAS ORDENADAS Y REALISTAS)", "UI-SYS-01 · WEB & MÓVIL")

    # 3 pantallas estructuradas lado a lado
    # Pantalla 3A: Planificador de Trayectos
    s1x, s1y, s1w, s1h = px + 20, py + 54, 520, 478
    c.rect(s1x, s1y, s1w, s1h, fill="#FFFFFF", stroke="#111111", sw=1.5, rx=6)
    c.rect(s1x, s1y, s1w, 34, fill="#0F172A", rx=4)
    c.text(s1x + 14, s1y + 17, "01 · PLANIFICADOR DE TRAYECTOS", size=10.5, color="#FFFFFF", font_kind="mono", weight="bold", v_center=True)
    c.text(s1x + s1w - 14, s1y + 17, "simma.transit/ruta", size=9.0, color="#94A3B8", font_kind="mono", anchor="end", v_center=True)

    # Campos origen / destino
    c.rect(s1x + 16, s1y + 48, s1w - 32, 34, fill="#F8FAFC", stroke="#94A3B8", sw=1.1, rx=4)
    c.circle(s1x + 32, s1y + 65, 5, fill="#0055A4")
    c.text(s1x + 46, s1y + 65, "ORIGEN:", size=8.8, color="#64748B", font_kind="mono", weight="bold", v_center=True)
    c.text(s1x + 104, s1y + 65, "Puerto Norte (L1 / L3)", size=11.0, color="#0F172A", font_kind="sans", weight="bold", v_center=True)

    c.rect(s1x + 16, s1y + 90, s1w - 32, 34, fill="#F8FAFC", stroke="#94A3B8", sw=1.1, rx=4)
    c.circle(s1x + 32, s1y + 107, 5, fill="#E11D48")
    c.text(s1x + 46, s1y + 107, "DESTINO:", size=8.8, color="#64748B", font_kind="mono", weight="bold", v_center=True)
    c.text(s1x + 104, s1y + 107, "Centro Cívico (L2 / L4)", size=11.0, color="#0F172A", font_kind="sans", weight="bold", v_center=True)

    # Selector de criterio + CTA
    c.pill(s1x + 86, s1y + 146, 136, 24, "MÁS RÁPIDO · 18m", fill="#0055A4", text_color="#FFFFFF", font_size=9.2, font_kind="mono")
    c.pill(s1x + 224, s1y + 146, 124, 24, "1 TRANSBORDO", fill="#E2E8F0", text_color="#0F172A", font_size=9.0, font_kind="mono")
    c.pill(s1x + 354, s1y + 146, 120, 24, "PMR ACCESIBLE", fill="#E2E8F0", text_color="#0F172A", font_size=9.0, font_kind="mono")

    # Tarjeta de resultado de ruta paso a paso
    c.rect(s1x + 16, s1y + 172, s1w - 32, 290, fill="#F8FAFC", stroke="#CBD5E1", sw=1.1, rx=5)
    c.text(s1x + 30, s1y + 194, "ITINERARIO ÓPTIMO · SALIDA 08:14 → LLEGADA 08:32", size=10.0, color="#0F172A", font_kind="mono", weight="bold")
    c.text(s1x + s1w - 30, s1y + 194, "TARIFA: Z1–Z2", size=9.5, color="#0055A4", font_kind="mono", weight="bold", anchor="end")
    c.line(s1x + 28, s1y + 206, s1x + s1w - 28, s1y + 206, stroke="#E2E8F0", sw=1.0)

    # Tramo 1
    c.line(s1x + 42, s1y + 226, s1x + 42, s1y + 302, stroke="#0055A4", sw=5.5, cap="round")
    c.circle(s1x + 42, s1y + 226, 6.5, fill="#FFFFFF", stroke="#0055A4", sw=2.5)
    c.circle(s1x + 42, s1y + 302, 6.5, fill="#FFFFFF", stroke="#111111", sw=2.5)
    c.pill(s1x + 76, s1y + 226, 36, 20, "L1", fill="#0055A4", text_color="#FFFFFF", font_size=10.0)
    c.text(s1x + 104, s1y + 226, "Puerto Norte → Estación Central", size=11.0, color="#0F172A", font_kind="sans", weight="bold", v_center=True)
    c.text(s1x + 64, s1y + 248, "Dirección: Parque Sur · Serie M-900 · Andén 1", size=9.5, color="#475569")
    c.text(s1x + 64, s1y + 266, "5 paradas · 9 min · Ocupación media (48%)", size=9.5, color="#475569", font_kind="mono")

    # Transbordo
    c.rect(s1x + 62, s1y + 288, s1w - 94, 30, fill="#FFFFFF", stroke="#CBD5E1", sw=1.0, rx=4)
    c.text(s1x + 74, s1y + 303, "TRANSBORDO EN ESTACIÓN CENTRAL · Pasillo Nivel -1 (2 min · Ascensor PMR)", size=9.0, color="#0F172A", font_kind="mono", weight="bold", v_center=True)

    # Tramo 2
    c.line(s1x + 42, s1y + 332, s1x + 42, s1y + 412, stroke="#E11D48", sw=5.5, cap="round")
    c.circle(s1x + 42, s1y + 332, 6.5, fill="#FFFFFF", stroke="#111111", sw=2.5)
    c.circle(s1x + 42, s1y + 412, 6.5, fill="#FFFFFF", stroke="#E11D48", sw=2.5)
    c.pill(s1x + 76, s1y + 336, 36, 20, "L2", fill="#E11D48", text_color="#FFFFFF", font_size=10.0)
    c.text(s1x + 104, s1y + 336, "Estación Central → Centro Cívico", size=11.0, color="#0F172A", font_kind="sans", weight="bold", v_center=True)
    c.text(s1x + 64, s1y + 358, "Dirección: Mirador Este · Vía 2 (Andén Lateral)", size=9.5, color="#475569")
    c.text(s1x + 64, s1y + 376, "4 paradas · 7 min · Salida A2 Plaza Cívica", size=9.5, color="#475569", font_kind="mono")
    c.text(s1x + 64, s1y + 412, "Llegada estimada: 08:32 · Puntualidad en tramo 99.6%", size=9.5, color="#15803D", font_kind="mono", weight="bold", v_center=True)

    # Pantalla 3B: Próximos Arribos en Vivo
    s2x, s2y, s2w, s2h = s1x + s1w + 18, py + 54, 494, 478
    c.rect(s2x, s2y, s2w, s2h, fill="#FFFFFF", stroke="#111111", sw=1.5, rx=6)
    c.rect(s2x, s2y, s2w, 34, fill="#0F172A", rx=4)
    c.text(s2x + 14, s2y + 17, "02 · ARRIBOS EN VIVO · ESTACIÓN CENTRAL", size=10.5, color="#FFFFFF", font_kind="mono", weight="bold", v_center=True)
    c.circle(s2x + s2w - 58, s2y + 17, 4.0, fill="#22C55E")
    c.text(s2x + s2w - 14, s2y + 17, "EN VIVO", size=9.0, color="#4ADE80", font_kind="mono", weight="bold", anchor="end", v_center=True)

    # Cabecera de tabla
    c.rect(s2x + 14, s2y + 48, s2w - 28, 24, fill="#F1F5F9")
    c.text(s2x + 24, s2y + 60, "LÍNEA / DESTINO", size=8.8, color="#475569", font_kind="mono", weight="bold", v_center=True)
    c.text(s2x + 286, s2y + 60, "FLOTA / OCUP.", size=8.8, color="#475569", font_kind="mono", weight="bold", v_center=True)
    c.text(s2x + s2w - 24, s2y + 60, "ARRIBO", size=8.8, color="#475569", font_kind="mono", weight="bold", anchor="end", v_center=True)

    arrivals = [
        ("L1", "#0055A4", "Dir. Parque Sur", "Andén 1 · Isla", "M-900", 3, "00:45"),
        ("L-AV", "#0284C7", "Expreso Aeropuerto", "Andén 3 · Expr.", "AL-450", 2, "01:30"),
        ("L2", "#E11D48", "Dir. Mirador Este", "Andén 4 · Lat.", "M-900", 4, "02:15"),
        ("L4", "#D97706", "Dir. Valle Poniente", "Andén 5 · Lat.", "M-900", 2, "03:40"),
        ("L-A", "#1E293B", "Anillo Horario", "Andén 2 · Expr.", "AL-450", 3, "04:50"),
        ("L3", "#10B981", "Dir. Jardines", "Andén 6 · Isla", "M-900", 1, "06:10"),
    ]
    for idx, (code, col, dest, plat, model, occ, eta) in enumerate(arrivals):
        ry = s2y + 82 + idx * 62
        c.rect(s2x + 14, ry, s2w - 28, 54, fill="#FFFFFF" if idx % 2 == 0 else "#F8FAFC", stroke="#E2E8F0", sw=1.0, rx=4)
        c.pill(s2x + 42, ry + 27, 42, 24, code, fill=col, text_color="#FFFFFF", font_size=10.0)
        c.text(s2x + 74, ry + 19, dest, size=11.0, color="#0F172A", font_kind="sans", weight="bold", v_center=True)
        c.text(s2x + 74, ry + 38, plat, size=9.2, color="#64748B", font_kind="mono", v_center=True)
        c.text(s2x + 286, ry + 18, model, size=9.2, color="#0F172A", font_kind="mono", weight="bold", v_center=True)
        # Barras de ocupación (5 coches)
        for seg in range(5):
            seg_col = "#0055A4" if seg < occ else "#E2E8F0"
            if occ >= 4 and seg < occ:
                seg_col = "#D97706"
            c.rect(s2x + 286 + seg * 15, ry + 32, 12, 8, fill=seg_col, rx=1.5)
        c.text(s2x + s2w - 24, ry + 27, eta, size=13.5, color="#0F172A" if idx > 0 else "#0055A4", font_kind="mono", weight="bold", anchor="end", v_center=True)

    # Pantalla 3C: Estado de Líneas
    s3x, s3y, s3w, s3h = s2x + s2w + 18, py + 54, 510, 478
    c.rect(s3x, s3y, s3w, s3h, fill="#FFFFFF", stroke="#111111", sw=1.5, rx=6)
    c.rect(s3x, s3y, s3w, 34, fill="#0F172A", rx=4)
    c.text(s3x + 14, s3y + 17, "03 · ESTADO OPERATIVO DE LA RED", size=10.5, color="#FFFFFF", font_kind="mono", weight="bold", v_center=True)
    c.text(s3x + s3w - 14, s3y + 17, "DISP. 99.3%", size=9.5, color="#4ADE80", font_kind="mono", weight="bold", anchor="end", v_center=True)

    statuses = [
        ("L1", "#0055A4", "Puerto Norte – Parque Sur", "Normal · 110 s", "#16A34A"),
        ("L2", "#E11D48", "Poniente – Mirador Este", "Normal · 120 s", "#16A34A"),
        ("L3", "#10B981", "Puerto Norte – Jardines", "Normal · 135 s", "#16A34A"),
        ("L4", "#D97706", "Valle – Universidad", "Regulado · 210 s", "#D97706"),
        ("L5", "#7C3AED", "Observatorio – Puerto Sur", "Normal · 150 s", "#16A34A"),
        ("L6", "#0891B2", "Ribera – Tecnológico", "Normal · 140 s", "#16A34A"),
        ("L7", "#DB2777", "Alameda – Bosque Alto", "Normal · 160 s", "#16A34A"),
        ("L8", "#EA580C", "Centro – Delta Sur", "Ampliación Sur", "#0284C7"),
        ("L-A", "#1E293B", "Anillo Periférico (Circular)", "Normal · 150 s", "#16A34A"),
        ("L-AV", "#0284C7", "Expreso Aeropuerto (AL-450)", "Expreso · 240 s", "#16A34A"),
    ]
    for idx, (code, col, route, st_txt, st_col) in enumerate(statuses):
        ry = s3y + 46 + idx * 41
        c.rect(s3x + 14, ry, s3w - 28, 35, fill="#F8FAFC", stroke="#E2E8F0", sw=0.9, rx=4)
        c.pill(s3x + 40, ry + 17.5, 40, 22, code, fill=col, text_color="#FFFFFF", font_size=9.5)
        c.text(s3x + 70, ry + 17.5, route, size=10.5, color="#0F172A", font_kind="sans", weight="semi", v_center=True)
        c.circle(s3x + s3w - 134, ry + 17.5, 4.0, fill=st_col)
        c.text(s3x + s3w - 24, ry + 17.5, st_txt, size=9.4, color=st_col, font_kind="mono", weight="bold", anchor="end", v_center=True)


# -----------------------------------------------------------------------------
# PANEL 02: MAPA ESQUEMÁTICO DE LA RED (ESTILO LONDON TUBE + BARCELONA / CDMX)
# -----------------------------------------------------------------------------

def draw_panel_network_map(c: BoardCanvas) -> None:
    px, py, pw, ph = 56, 738, 1724, 680
    draw_panel_frame(c, px, py, pw, ph, "PANEL 02", "MAPA ESQUEMÁTICO DE LA RED (GEOMETRÍA 45°/90° · INSPIRACIÓN LONDON TUBE / BCN / CDMX)", "CART-SCH-01 · 10 LÍNEAS + EXPRESO")

    mx, my, mw, mh = px + 14, py + 48, pw - 28, ph - 60
    c.rect(mx, my, mw, mh, fill="#FFFFFF", stroke="#CBD5E1", sw=1.0)

    # 1. Guiños geográficos sutiles (Río Asura en 45°/90° y Frente Marítimo / Lacustre SE)
    # Frente lacustre / marítimo sureste (estilo Barcelona)
    sea_poly = [(mx + 1240, my + mh), (mx + 1380, my + mh - 140), (mx + mw, my + mh - 140), (mx + mw, my + mh)]
    c.polygon(sea_poly, fill="#E0F2FE", stroke="#BAE6FD", sw=1.2)
    c.text(mx + mw - 140, my + mh - 36, "BAHÍA DEL SURESTE", size=11.0, color="#0369A1", font_kind="mono", weight="bold", anchor="middle")

    # Río Asura a 45° y 90°
    river_pts = [
        (mx + 120, my),
        (mx + 340, my + 220),
        (mx + 960, my + 220),
        (mx + 1260, my + 520),
        (mx + 1350, my + mh),
    ]
    c.rounded_transit_path(river_pts, color="#E0F2FE", sw=26.0, radius=24.0)
    c.rounded_transit_path(river_pts, color="#BAE6FD", sw=2.0, radius=24.0)
    c.text(mx + 640, my + 220, "RÍO ASURA · CANAL CENTRAL", size=9.2, color="#0284C7", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    # Zonas tarifarias concéntricas sutiles (estilo London Zones)
    c.rect(mx + 560, my + 165, 560, 290, fill="none", stroke="#E2E8F0", sw=1.3, rx=40, dash=[8, 6])
    c.text(mx + 576, my + 182, "ZONA 1 · NÚCLEO HISTÓRICO", size=9.0, color="#94A3B8", font_kind="mono", weight="bold")
    c.rect(mx + 340, my + 80, 1000, 460, fill="none", stroke="#E2E8F0", sw=1.1, rx=70, dash=[6, 6])
    c.text(mx + 358, my + 98, "ZONA 2 · ANILLO INTERMEDIO", size=9.0, color="#94A3B8", font_kind="mono", weight="bold")

    # Coordenadas ancla del grafo octilineal (todas estrictamente en 45° / 90°)
    # Centro base: cx0 = mx + 840, cy0 = my + 310
    cx0 = mx + 840
    cy0 = my + 310

    # Líneas en geometría estricta de 45° y 90° con trazos uniformes (sw=7.0)
    lines_geom = [
        # L-A Anillo Periférico (Octágono regular 45°/90°)
        ("L-A", "#1E293B", 6.5, None, [
            (cx0 - 260, cy0 - 180),
            (cx0 + 260, cy0 - 180),
            (cx0 + 380, cy0 - 60),
            (cx0 + 380, cy0 + 80),
            (cx0 + 260, cy0 + 200),
            (cx0 - 260, cy0 + 200),
            (cx0 - 380, cy0 + 80),
            (cx0 - 380, cy0 - 60),
            (cx0 - 260, cy0 - 180),
        ]),
        # L1 Azul Cobalto: Puerto Norte (N) -> Estación Central -> Parque Sur (S)
        ("L1", "#0055A4", 7.2, None, [
            (cx0 - 140, my + 48),
            (cx0 - 140, cy0 - 180),
            (cx0 - 40, cy0 - 80),
            (cx0 - 40, cy0 + 200),
            (cx0 - 40, my + mh - 46),
        ]),
        # L2 Rojo Carmín: Valle Poniente (W) -> Estación Central -> Centro Cívico -> Mirador Este (E)
        ("L2", "#E11D48", 7.2, None, [
            (mx + 120, cy0),
            (cx0 + 180, cy0),
            (cx0 + 260, cy0 - 80),
            (mx + mw - 130, cy0 - 80),
        ]),
        # L3 Verde Esmeralda: Puerto Norte -> NW -> Diagonal Central -> Jardines (SE)
        ("L3", "#10B981", 7.2, None, [
            (cx0 - 140, my + 48),
            (cx0 - 260, my + 48),
            (cx0 - 380, cy0 - 140),
            (cx0 - 380, cy0 - 60),
            (cx0 - 240, cy0 + 80),
            (cx0 + 140, cy0 + 80),
            (cx0 + 380, cy0 + 80),
            (cx0 + 520, cy0 + 220),
            (mx + mw - 180, cy0 + 220),
        ]),
        # L4 Oro Ocre: Bosque Alto (NW) -> Central -> Universidad -> Sur
        ("L4", "#D97706", 7.2, None, [
            (mx + 220, my + 90),
            (mx + 380, my + 90),
            (cx0 - 40, cy0 - 180),
            (cx0 - 40, cy0 - 10),
            (cx0 + 100, cy0 - 10),
            (cx0 + 100, cy0 + 200),
            (cx0 + 100, my + mh - 56),
        ]),
        # L5 Violeta: Observatorio (SW) -> Central -> Puerto Este
        ("L5", "#7C3AED", 7.2, None, [
            (mx + 180, my + mh - 68),
            (mx + 380, my + mh - 68),
            (cx0 - 260, cy0 + 120),
            (cx0 - 40, cy0 + 120),
            (cx0 + 100, cy0 - 20),
            (cx0 + 380, cy0 - 20),
            (mx + mw - 190, cy0 - 20),
        ]),
        # L6 Turquesa: Ribera Norte -> Tecnológico
        ("L6", "#0891B2", 7.2, None, [
            (cx0 + 140, my + 48),
            (cx0 + 140, cy0 - 180),
            (cx0 + 260, cy0 - 60),
            (cx0 + 260, cy0 + 200),
            (cx0 + 380, cy0 + 200),
        ]),
        # L7 Magenta: Alameda (W) -> Sur
        ("L7", "#DB2777", 7.2, None, [
            (mx + 130, cy0 + 120),
            (cx0 - 380, cy0 + 120),
            (cx0 - 260, cy0 + 200),
            (cx0 - 140, cy0 + 200),
            (cx0 - 140, my + mh - 46),
        ]),
        # L8 Naranja: Delta Sur (ampliación discontinua en extremo)
        ("L8", "#EA580C", 7.2, None, [
            (cx0 - 40, cy0 + 80),
            (cx0 + 220, cy0 + 80),
            (cx0 + 320, cy0 + 180),
            (cx0 + 320, my + mh - 90),
        ]),
        # L-AV Expreso Aeropuerto (AL-450, doble línea / trazo celeste intenso)
        ("L-AV", "#0284C7", 8.0, None, [
            (cx0 - 40, cy0),
            (cx0 + 260, cy0 - 180),
            (cx0 + 520, cy0 - 180),
            (mx + mw - 110, my + 60),
        ]),
    ]

    for code, col, sw, dash, pts in lines_geom:
        c.rounded_transit_path(pts, color=col, sw=sw, radius=18.0, dash=dash, outline="#FFFFFF")
    # Núcleo blanco interior en L-AV para denotar servicio Expreso Alta Velocidad
    c.rounded_transit_path(lines_geom[-1][4], color="#FFFFFF", sw=2.2, radius=18.0)

    # Estaciones de correspondencia (cápsulas London Tube) y estaciones simples
    interchanges = [
        (cx0 - 40, cy0, 32, 16, 0, "ESTACIÓN CENTRAL", ("L1", "L2", "L4", "L-AV"), "top-left"),
        (cx0 - 140, cy0 - 180, 26, 14, 0, "Puerta del Norte", ("L1", "L-A"), "top-left"),
        (cx0 - 40, cy0 - 180, 26, 14, 0, "Arco Norte", ("L4", "L-A"), "top-right"),
        (cx0 + 140, cy0 - 180, 26, 14, 0, "Ribera Alta", ("L6", "L-A"), "top"),
        (cx0 + 260, cy0 - 180, 26, 14, 0, "Vía Exprés", ("L-A", "L-AV"), "top-right"),
        (cx0 + 180, cy0, 26, 14, 0, "Centro Cívico", ("L2", "L6"), "bottom-right"),
        (cx0 + 260, cy0 - 80, 24, 14, 0, "Catedral", ("L2", "L6"), "top-left"),
        (cx0 - 380, cy0 - 60, 26, 14, 0, "Plaza Poniente", ("L3", "L-A"), "left"),
        (cx0 - 380, cy0 + 80, 26, 14, 0, "Alameda Sur", ("L3", "L7", "L-A"), "left"),
        (cx0 - 40, cy0 + 80, 28, 14, 0, "Insurgentes", ("L1", "L3", "L8"), "bottom-left"),
        (cx0 - 40, cy0 + 200, 26, 14, 0, "Calzada Sur", ("L1", "L-A"), "bottom-left"),
        (cx0 + 100, cy0 + 200, 26, 14, 0, "Universidad", ("L4", "L-A"), "bottom-right"),
        (cx0 + 380, cy0 + 80, 26, 14, 0, "Estadio Este", ("L3", "L-A"), "right"),
        (cx0 - 140, my + 48, 26, 14, 0, "Puerto Norte", ("L1", "L3"), "right"),
    ]

    for sx, sy, w, h, _, name, _, pos in interchanges:
        c.rect(sx - w / 2, sy - h / 2, w, h, fill="#FFFFFF", stroke="#111111", sw=2.6, rx=h / 2)
        ox, oy, anch = {
            "top": (0, -15, "middle"),
            "top-left": (-10, -14, "end"),
            "top-right": (10, -14, "start"),
            "bottom-left": (-10, 17, "end"),
            "bottom-right": (10, 17, "start"),
            "left": (-18, 0, "end"),
            "right": (18, 0, "start"),
        }[pos]
        # Fondo blanco tras etiqueta para lectura limpia sobre cruces
        tw_lbl = len(name) * 6.4 + 8
        bx = sx + ox - (tw_lbl / 2 if anch == "middle" else (tw_lbl if anch == "end" else 0))
        c.rect(bx, sy + oy - 7, tw_lbl, 14, fill="#FFFFFF", fill_opacity=0.88, rx=2)
        c.text(sx + ox, sy + oy, name, size=9.8, color="#0F172A", font_kind="sans", weight="bold", anchor=anch, v_center=True)

    # Estaciones intermedias (ticks / nodos circulares limpios)
    simple_stops = [
        (mx + 220, cy0, "#E11D48", "Valle Poniente", "bottom"),
        (mx + 340, cy0, "#E11D48", "San Mateo", "top"),
        (mx + 500, cy0, "#E11D48", "La Raza", "bottom"),
        (mx + mw - 230, cy0 - 80, "#E11D48", "Jardín Real", "top"),
        (mx + mw - 130, cy0 - 80, "#E11D48", "Mirador Este", "bottom"),
        (mx + mw - 190, cy0 - 20, "#7C3AED", "Puerto Este", "bottom"),
        (cx0 - 40, my + mh - 46, "#0055A4", "Parque Sur", "right"),
        (mx + mw - 110, my + 60, "#0284C7", "AEROPUERTO T1/T2", "left"),
        (mx + 220, my + 90, "#D97706", "Bosque Alto", "top"),
        (mx + 180, my + mh - 68, "#7C3AED", "Observatorio", "top"),
        (mx + mw - 180, cy0 + 220, "#10B981", "Jardines", "bottom"),
        (cx0 + 320, my + mh - 90, "#EA580C", "Delta Sur", "left"),
        (cx0 - 140, my + mh - 46, "#DB2777", "San Ángel", "left"),
    ]
    for sx, sy, col, name, pos in simple_stops:
        c.circle(sx, sy, 5.2, fill="#FFFFFF", stroke=col, sw=2.8)
        ox, oy, anch = {
            "top": (0, -13, "middle"),
            "bottom": (0, 14, "middle"),
            "left": (-10, 0, "end"),
            "right": (10, 0, "start"),
        }[pos]
        c.text(sx + ox, sy + oy, name, size=9.2, color="#1E293B", font_kind="sans", weight="semi", anchor=anch, v_center=True)

    # Escudos de terminales y pictogramas estilo CDMX/BCN
    badges = [
        (cx0 - 140, my + 24, "L1", "#0055A4"),
        (cx0 - 40, my + mh - 24, "L1", "#0055A4"),
        (mx + 82, cy0, "L2", "#E11D48"),
        (mx + mw - 92, cy0 - 80, "L2", "#E11D48"),
        (mx + mw - 140, cy0 + 220, "L3", "#10B981"),
        (mx + 182, my + 90, "L4", "#D97706"),
        (mx + 142, my + mh - 68, "L5", "#7C3AED"),
        (mx + mw - 150, cy0 - 20, "L5", "#7C3AED"),
        (cx0 + 140, my + 24, "L6", "#0891B2"),
        (mx + 94, cy0 + 120, "L7", "#DB2777"),
        (cx0 + 320, my + mh - 66, "L8", "#EA580C"),
        (cx0 + 380, cy0 - 10, "L-A", "#1E293B"),
        (mx + mw - 72, my + 60, "L-AV", "#0284C7"),
    ]
    for bx, by, code, col in badges:
        c.pill(bx, by, 34, 18, code, fill=col, text_color="#FFFFFF", font_size=8.8)

    # Leyenda compacta del mapa (abajo izquierda)
    lx, ly = mx + 16, my + mh - 116
    c.rect(lx, ly, 310, 102, fill="#FFFFFF", stroke="#CBD5E1", sw=1.1, rx=4)
    c.text(lx + 12, ly + 17, "LEYENDA ESQUEMÁTICA (TRAZO 45° / 90°)", size=8.8, color="#0F172A", font_kind="mono", weight="bold")
    c.rect(lx + 16, ly + 31, 22, 12, fill="#FFFFFF", stroke="#111111", sw=2.2, rx=6)
    c.text(lx + 48, ly + 37, "Correspondencia múltiple (Cápsula)", size=9.0, color="#334155", v_center=True)
    c.circle(lx + 27, ly + 57, 4.5, fill="#FFFFFF", stroke="#0055A4", sw=2.4)
    c.text(lx + 48, ly + 57, "Estación intermedia / Terminal", size=9.0, color="#334155", v_center=True)
    c.line(lx + 16, ly + 77, lx + 38, ly + 77, stroke="#0284C7", sw=6.0)
    c.line(lx + 16, ly + 77, lx + 38, ly + 77, stroke="#FFFFFF", sw=2.0)
    c.text(lx + 48, ly + 77, "Expreso Aeropuerto (Serie AL-450)", size=9.0, color="#334155", v_center=True)


# -----------------------------------------------------------------------------
# PANEL 04: PLANO TÉCNICO DE ESTACIÓN
# -----------------------------------------------------------------------------

def draw_panel_station_plan(c: BoardCanvas) -> None:
    px, py, pw, ph = 1804, 738, 1340, 680
    draw_panel_frame(c, px, py, pw, ph, "PANEL 04", "PLANO TÉCNICO DE ESTACIÓN INTERMODAL (PLANTA GENERAL)", "EST-PLN-01 · ESCALA 1:250")

    ax, ay, aw, ah = px + 18, py + 50, pw - 36, ph - 108
    c.rect(ax, ay, aw, ah, fill="#FFFFFF", stroke="#94A3B8", sw=1.0)

    # Cuadrícula CAD de estación
    for gx in range(int(ax) + 40, int(ax + aw), 40):
        c.line(gx, ay, gx, ay + ah, stroke="#F1F5F9", sw=0.8)
    for gy in range(int(ay) + 40, int(ay + ah), 40):
        c.line(ax, gy, ax + aw, gy, stroke="#F1F5F9", sw=0.8)

    # Nivel Calle superior (Accesos A1 y A2)
    c.line(ax + 30, ay + 66, ax + aw - 30, ay + 66, stroke="#64748B", sw=1.2, dash=[8, 4])
    c.text(ax + 40, ay + 48, "NIVEL CALZADA (±0.00 m) · AV. METROPOLITANA", size=9.5, color="#475569", font_kind="mono", weight="bold")

    # Cuerpo principal de la estación (Vestíbulo + Zona Andenes)
    sx, sy, sw, sh = ax + 76, ay + 92, aw - 152, ah - 144
    c.rect(sx, sy, sw, sh, fill="#F8FAFC", stroke="#111111", sw=2.4)
    # Muros perimetrales con achurado
    c.rect(sx, sy, sw, 10, fill="#FFFFFF", stroke="#111111", sw=1.2)
    c.hatch_rect(sx, sy, sw, 10, spacing=8, stroke="#94A3B8", sw=0.7)
    c.rect(sx, sy + sh - 10, sw, 10, fill="#FFFFFF", stroke="#111111", sw=1.2)
    c.hatch_rect(sx, sy + sh - 10, sw, 10, spacing=8, stroke="#94A3B8", sw=0.7)

    # Accesos calle A1 (Norte-Izq), A2 (Norte-Der), A3 (Poniente), A4 (Oriente)
    entrances = [
        (sx + 130, sy - 26, 92, 26, "ACCESO A1 · NORTE"),
        (sx + sw - 222, sy - 26, 92, 26, "ACCESO A2 · PLAZA"),
        (sx - 56, sy + 115, 56, 70, "A3"),
        (sx + sw, sy + 115, 56, 70, "A4"),
    ]
    for ex, ey, ew, eh, lbl in entrances:
        c.rect(ex, ey, ew, eh, fill="#FFFFFF", stroke="#111111", sw=1.4)
        c.text(ex + ew / 2, ey + eh / 2, lbl, size=8.4, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    # Escaleras fijas E1, E2 en accesos superiores (peldaños dibujados)
    for ex in (sx + 144, sx + sw - 208):
        c.rect(ex, sy + 12, 64, 52, fill="#FFFFFF", stroke="#111111", sw=1.1)
        for step in range(8):
            sy_step = sy + 16 + step * 6
            c.line(ex + 3, sy_step, ex + 61, sy_step, stroke="#64748B", sw=0.8)
        c.line(ex + 32, sy + 16, ex + 32, sy + 58, stroke="#0055A4", sw=1.4)
        c.polygon([(ex + 32, sy + 60), (ex + 28, sy + 52), (ex + 36, sy + 52)], fill="#0055A4")

    # Vestíbulo / Mezzanine (Nivel -4.80 m)
    vx, vy, vw, vh = sx + 22, sy + 68, sw - 44, 82
    c.rect(vx, vy, vw, vh, fill="#FFFFFF", stroke="#475569", sw=1.2)
    c.text(vx + 12, vy + 15, "VESTÍBULO / MEZZANINE (COTA -4.80 m) · ZONA LIBRE & CONTROL TARIFARIO", size=9.0, color="#0F172A", font_kind="mono", weight="bold")

    # Máquinas expendedoras (TVM) y Oficina PCCO
    c.rect(vx + 16, vy + 30, 94, 34, fill="#E2E8F0", stroke="#111111", sw=1.0)
    c.text(vx + 63, vy + 47, "TVM / TAQUILLA", size=8.0, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)
    c.rect(vx + vw - 126, vy + 28, 110, 42, fill="#E2E8F0", stroke="#111111", sw=1.0)
    c.text(vx + vw - 71, vy + 42, "CUARTO TÉCNICO", size=7.8, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)
    c.text(vx + vw - 71, vy + 56, "/ PCCO LOCAL", size=7.8, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    # Batería de torniquetes (Control Tarifario)
    tx_start = vx + 154
    for i in range(10):
        gx = tx_start + i * 31
        c.rect(gx, vy + 38, 8, 22, fill="#111111", rx=1)
        c.line(gx + 14, vy + 46, gx + 23, vy + 46, stroke="#0055A4", sw=1.5)
    c.text(tx_start + 150, vy + 29, "BATERÍA DE TORNIQUETES BIDIRECCIONALES (10 PASOS + PMR)", size=8.0, color="#475569", font_kind="mono", weight="bold", anchor="middle")

    # Ascensor PMR 01 en vestíbulo
    c.rect(vx + 494, vy + 30, 46, 38, fill="#DBEAFE", stroke="#0055A4", sw=1.6, rx=3)
    c.line(vx + 494, vy + 30, vx + 540, vy + 68, stroke="#0055A4", sw=0.8)
    c.line(vx + 540, vy + 30, vx + 494, vy + 68, stroke="#0055A4", sw=0.8)
    c.text(vx + 560, vy + 49, "ASC-01 PMR", size=8.0, color="#0055A4", font_kind="mono", weight="bold", v_center=True)

    # Banda de circulación vertical (Escaleras mecánicas EM1/EM3 y fijas E3/E4)
    circ_y = vy + vh + 8
    for idx, mx_pos in enumerate((vx + 130, vx + 300, vx + 670, vx + 840)):
        c.rect(mx_pos, circ_y, 58, 40, fill="#F1F5F9", stroke="#111111", sw=1.2)
        for st in range(5):
            c.line(mx_pos + 3, circ_y + 6 + st * 7, mx_pos + 55, circ_y + 6 + st * 7, stroke="#64748B", sw=0.8)
        c.text(mx_pos + 29, circ_y + 20, f"EM{idx + 1}" if idx % 2 == 0 else f"E{idx + 2}", size=8.2, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    # Zona de Vías y Andén Central Isla (Nivel -13.50 m)
    tr1_y = sy + 204
    plat_y = sy + 244
    tr2_y = sy + 324
    # Vía 1 (Norte)
    c.rect(sx + 16, tr1_y, sw - 32, 34, fill="#E2E8F0", stroke="#475569", sw=1.0)
    c.line(sx + 16, tr1_y + 10, sx + sw - 16, tr1_y + 10, stroke="#111111", sw=1.6)
    c.line(sx + 16, tr1_y + 24, sx + sw - 16, tr1_y + 24, stroke="#111111", sw=1.6)
    for sl in range(int(sx + 24), int(sx + sw - 24), 18):
        c.line(sl, tr1_y + 6, sl, tr1_y + 28, stroke="#94A3B8", sw=1.0)
    c.text(sx + 36, tr1_y + 17, "VÍA 1 · L1 DIR. PUERTO NORTE  ◀◀", size=8.4, color="#0055A4", font_kind="mono", weight="bold", v_center=True)

    # Andén Central Isla L1 (Wp = 12.0 m)
    c.rect(sx + 16, plat_y, sw - 32, 74, fill="#FFFFFF", stroke="#111111", sw=1.8)
    # Puertas automáticas de andén PSD / APG en ambos bordes
    c.line(sx + 26, plat_y + 4, sx + sw - 26, plat_y + 4, stroke="#0055A4", sw=2.6, dash=[18, 6])
    c.line(sx + 26, plat_y + 70, sx + sw - 26, plat_y + 70, stroke="#0055A4", sw=2.6, dash=[18, 6])
    # Franja podotáctil
    c.line(sx + 26, plat_y + 10, sx + sw - 26, plat_y + 10, stroke="#F59E0B", sw=1.6)
    c.line(sx + 26, plat_y + 64, sx + sw - 26, plat_y + 64, stroke="#F59E0B", sw=1.6)
    c.text(sx + 48, plat_y + 37, "ANDÉN CENTRAL ISLA L1 (Wp = 12.0 m · COTA -13.50 m · PSD/APG)", size=9.6, color="#0F172A", font_kind="mono", weight="bold", v_center=True)

    # Ascensores PMR 02 y 03 integrados limpiamente sobre el andén central
    for lx, l_lbl in ((vx + 530, "ASC-02"), (vx + 920, "ASC-03")):
        ly = plat_y + 19
        c.rect(lx, ly, 44, 36, fill="#DBEAFE", stroke="#0055A4", sw=1.6, rx=3)
        c.line(lx, ly, lx + 44, ly + 36, stroke="#0055A4", sw=0.8)
        c.line(lx + 44, ly, lx, ly + 36, stroke="#0055A4", sw=0.8)
        c.text(lx + 52, ly + 18, l_lbl + " PMR", size=7.8, color="#0055A4", font_kind="mono", weight="bold", v_center=True)

    # Vía 2 (Sur)
    c.rect(sx + 16, tr2_y, sw - 32, 34, fill="#E2E8F0", stroke="#475569", sw=1.0)
    c.line(sx + 16, tr2_y + 10, sx + sw - 16, tr2_y + 10, stroke="#111111", sw=1.6)
    c.line(sx + 16, tr2_y + 24, sx + sw - 16, tr2_y + 24, stroke="#111111", sw=1.6)
    for sl in range(int(sx + 24), int(sx + sw - 24), 18):
        c.line(sl, tr2_y + 6, sl, tr2_y + 28, stroke="#94A3B8", sw=1.0)
    c.text(sx + sw - 36, tr2_y + 17, "▶▶  VÍA 2 · L1 DIR. PARQUE SUR", size=8.4, color="#0055A4", font_kind="mono", weight="bold", anchor="end", v_center=True)

    # Pasillo de correspondencia a L2 / L4 (Nivel -21.00 m)
    cx_p = sx + sw - 270
    cy_p = tr2_y + 40
    c.rect(cx_p, cy_p, 240, 38, fill="#FEF3C7", stroke="#D97706", sw=1.6, rx=4)
    c.text(cx_p + 120, cy_p + 13, "CONEXIÓN L2 / L4 (-21.0 m)", size=8.6, color="#92400E", font_kind="mono", weight="bold", anchor="middle", v_center=True)
    c.text(cx_p + 120, cy_p + 27, "TAPIZ RODANTE 65 m · ⇄", size=8.2, color="#B45309", font_kind="mono", anchor="middle", v_center=True)

    # Salidas de emergencia presurizadas
    c.rect(sx + 24, tr2_y + 40, 158, 34, fill="#FEE2E2", stroke="#DC2626", sw=1.2, rx=3)
    c.text(sx + 103, tr2_y + 57, "SALIDA EMERGENCIA SE-1", size=8.0, color="#991B1B", font_kind="mono", weight="bold", anchor="middle", v_center=True)

    # Cotas del plano de estación
    c.dim_h(sx, sx + sw, sy + sh + 16, "L_EST = 160.0 m (LONGITUD DE ANDÉN 140.0 m)", sy + sh, sy + sh)
    c.dim_v(plat_y, plat_y + 74, sx - 24, "Wp=12m", sx + 16, sx + 16, side="left")

    # Leyenda de simbología arquitectónica (parte inferior del Panel 04)
    ly = py + ph - 46
    c.rect(ax, ly, aw, 32, fill="#F8FAFC", stroke="#CBD5E1", sw=1.0, rx=3)
    legend_items = [
        ("#0055A4", "PSD / APG Puertas Andén"),
        ("#F59E0B", "Franja Podotáctil PMR"),
        ("#DBEAFE", "Ascensor Universal PMR"),
        ("#D97706", "Pasillo Correspondencia"),
        ("#DC2626", "Salida Emergencia Presurizada"),
    ]
    for idx, (col, txt) in enumerate(legend_items):
        ix = ax + 18 + idx * 255
        c.rect(ix, ly + 10, 14, 12, fill=col, stroke="#111111", sw=0.8, rx=2)
        c.text(ix + 20, ly + 16, txt, size=8.8, color="#1E293B", font_kind="mono", weight="bold", v_center=True)


# -----------------------------------------------------------------------------
# PANEL 05: ARQUITECTURA DE LÍNEA (ENESOZTÜRK / DIMENSIONAL-DRAWING)
# -----------------------------------------------------------------------------

def _draw_track_pair_monochrome(c: BoardCanvas, cx_left: float, cx_right: float, rail_y: float) -> None:
    """Dibuja dos gálibos ferroviarios monocromos con ejes de vía y rieles."""
    for tx in (cx_left, cx_right):
        # Eje vertical de vía (centerline)
        c.line(tx, rail_y - 44, tx, rail_y + 8, stroke="#767676", sw=0.75, dash=[6, 3, 1.5, 3])
        # Rieles G0
        c.rect(tx - 11, rail_y - 3, 3, 3, fill="#111111")
        c.rect(tx + 8, rail_y - 3, 3, 3, fill="#111111")
        # Contorno de gálibo dinámico (dashed)
        c.rect(tx - 17, rail_y - 40, 34, 36, fill="none", stroke="#444444", sw=1.0, dash=[3, 2], rx=4)


def draw_panel_line_architecture(c: BoardCanvas) -> None:
    px, py, pw, ph = 56, 1442, 3088, 702
    draw_panel_frame(
        c,
        px,
        py,
        pw,
        ph,
        "PANEL 05",
        "ARQUITECTURA DE LÍNEA · CORTES TRANSVERSALES (CONVENCIÓN DIMENSIONAL-DRAWING: MONOCROMO, VARIABLES Y COTAS)",
        "ARQ-DIM-01 A 06 · REF: enesozturk/dimensional-drawing",
    )

    # 6 celdas estrictamente monocromas
    card_w = 494
    card_h = 486
    gap = 16
    start_x = px + 22
    start_y = py + 52

    cards = [
        ("ARQ-01", "SUBTERRÁNEO · CAJÓN CORTAR Y CUBRIR", "CUT-AND-COVER TRENCH / BOX"),
        ("ARQ-02", "SUBTERRÁNEO · MÉTODO AUSTRIACO", "NATM / SEQUENTIAL EXCAVATION"),
        ("ARQ-03", "SUBTERRÁNEO · SOLUCIÓN BARCELONA", "3 PLATFORMS / 2 CENTRAL TRACKS"),
        ("ARQ-04", "TÚNEL PROFUNDO · ESCUDO TBM + LUMBRERA", "DEEP TBM SEGMENTAL RING"),
        ("ARQ-05", "SUPERFICIAL · VÍA CONFINADA", "AT-GRADE ROW + FOOTBRIDGE"),
        ("ARQ-06", "VIADUCTO ELEVADO · TRABE CAJÓN", "PRESTRESSED BOX GIRDER + PIER"),
    ]

    for idx, (code, title, slot_tag) in enumerate(cards):
        cx = start_x + idx * (card_w + gap)
        cy = start_y
        c.rect(cx, cy, card_w, card_h, fill="#FFFFFF", stroke="#111111", sw=1.4)
        c.rect(cx, cy, card_w, 42, fill="#F4F4F5", stroke="#111111", sw=1.0)
        c.text(cx + 12, cy + 14, f"{code} · {title}", size=9.6, color="#111111", font_kind="mono", weight="bold")
        c.text(cx + 12, cy + 31, f"SLOT: {slot_tag}", size=8.4, color="#52525B", font_kind="mono")

        mid = cx + card_w / 2.0
        # --- 1. CUT-AND-COVER ---
        if idx == 0:
            surf_y = cy + 108
            c.line(cx + 28, surf_y, cx + card_w - 28, surf_y, stroke="#111111", sw=1.3, dash=[6, 3])
            c.text(cx + 34, surf_y - 11, "GRADE ±0.00 · OVERBURDEN S1", size=8.0, color="#444444", font_kind="mono")
            # Cajón estructural (muros pantalla + losa sup + losa vestíbulo + losa fondo)
            bx, by, bw, bh = cx + 96, cy + 148, 300, 210
            c.rect(bx, by, bw, bh, fill="#FFFFFF", stroke="#111111", sw=1.8)
            # Achurado en muros pantalla (tw) y losa superior/inferior (ts)
            c.hatch_rect(bx, by, 18, bh, spacing=7, stroke="#D4D4D8")
            c.hatch_rect(bx + bw - 18, by, 18, bh, spacing=7, stroke="#D4D4D8")
            c.hatch_rect(bx, by, bw, 16, spacing=7, stroke="#D4D4D8")
            c.hatch_rect(bx, by + bh - 16, bw, 16, spacing=7, stroke="#D4D4D8")
            c.rect(bx + 18, by + 16, bw - 36, bh - 32, fill="#FFFFFF", stroke="#111111", sw=1.2)
            # Losa intermedia de vestíbulo
            c.rect(bx + 18, by + 76, bw - 36, 12, fill="#F4F4F5", stroke="#111111", sw=1.2)
            c.hatch_rect(bx + 18, by + 76, bw - 36, 12, spacing=7, stroke="#D4D4D8")
            c.text(mid, by + 48, "MEZZANINE CONCOURSE · Hm", size=8.0, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)
            # Pilar central + 2 celdas de vía + andenes laterales
            c.rect(mid - 7, by + 88, 14, bh - 104, fill="#FFFFFF", stroke="#111111", sw=1.3)
            c.hatch_rect(mid - 7, by + 88, 14, bh - 104, spacing=6, stroke="#D4D4D8")
            # Andenes laterales
            c.rect(bx + 18, by + bh - 34, 44, 18, fill="#E4E4E7", stroke="#111111", sw=1.1)
            c.rect(bx + bw - 62, by + bh - 34, 44, 18, fill="#E4E4E7", stroke="#111111", sw=1.1)
            _draw_track_pair_monochrome(c, mid - 54, mid + 54, by + bh - 16)
            # Cotas dimH / dimV + detailRef
            c.dim_h(bx, bx + bw, by + bh + 28, "W_box = 2·Wt + Wp + 2·tw", by + bh, by + bh)
            c.dim_v(surf_y, by + bh, bx + bw + 18, "H1", bx + bw, bx + bw)
            c.dim_v(by + 88, by + bh - 16, bx - 16, "Hp", bx, bx, side="left")
            c.callout(bx + 9, by + 30, bx - 18, by + 20, bx - 22, "WALL tw", align="end", font_size=7.6)
            c.detail_ref(bx + bw - 32, by + bh - 34, 15, bx + bw + 10, by + bh - 62, "DET A · PSD", align="start")

        # --- 2. NATM (MÉTODO AUSTRIACO) ---
        elif idx == 1:
            surf_y = cy + 96
            c.line(cx + 28, surf_y, cx + card_w - 28, surf_y, stroke="#111111", sw=1.2, dash=[6, 3])
            c.text(cx + 34, surf_y - 11, "ROCK / SOIL MASS · EXCAVATION", size=8.0, color="#444444", font_kind="mono")
            vcx, vcy = mid, cy + 258
            # Bulones radiales (Rock Bolts Lb)
            for ang_deg in (-150, -125, -100, -75, -50, -30):
                rad_a = math.radians(ang_deg)
                x_in = vcx + 124 * math.cos(rad_a)
                y_in = vcy + 100 * math.sin(rad_a)
                x_out = vcx + 168 * math.cos(rad_a)
                y_out = vcy + 140 * math.sin(rad_a)
                c.line(x_in, y_in, x_out, y_out, stroke="#767676", sw=1.1, dash=[4, 2])
                c.circle(x_out, y_out, 2.0, fill="#111111")
            # Bóveda ovoide exterior (sostenimiento primario Shotcrete tp)
            outer_natm = []
            inner_natm = []
            for k in range(37):
                a = math.radians(-180 + k * 5)
                outer_natm.append((vcx + 126 * math.cos(a), vcy + 102 * math.sin(a)))
                inner_natm.append((vcx + 108 * math.cos(a), vcy + 84 * math.sin(a)))
            # Invert curvo inferior
            outer_natm.extend([(vcx + 114, vcy + 56), (vcx, vcy + 76), (vcx - 114, vcy + 56)])
            inner_natm.extend([(vcx + 98, vcy + 44), (vcx, vcy + 60), (vcx - 98, vcy + 44)])
            c.polygon(outer_natm, fill="#E4E4E7", stroke="#111111", sw=1.7)
            c.polygon(inner_natm, fill="#FFFFFF", stroke="#111111", sw=1.5)
            # Membrana impermeabilizante punteada
            mem_pts = [(vcx + 117 * math.cos(math.radians(-180 + k * 5)), vcy + 93 * math.sin(math.radians(-180 + k * 5))) for k in range(37)]
            c.polyline(mem_pts, stroke="#767676", sw=0.9, dash=[3, 3])
            # Losa de solera y andenes
            c.rect(vcx - 90, vcy + 34, 180, 12, fill="#F4F4F5", stroke="#111111", sw=1.1)
            c.rect(vcx - 40, vcy + 14, 80, 20, fill="#E4E4E7", stroke="#111111", sw=1.1)
            _draw_track_pair_monochrome(c, vcx - 64, vcx + 64, vcy + 34)
            c.dim_h(vcx - 126, vcx + 126, vcy + 118, "W_natm = 2·R1 + 2·ts", vcy + 40, vcy + 40)
            c.dim_v(vcy - 102, vcy + 76, vcx + 142, "H_natm", vcx, vcx)
            c.callout(vcx - 112, vcy - 70, vcx - 142, vcy - 98, vcx - 152, "BOLT Lb", align="end", font_size=7.6)
            c.callout(vcx + 116, vcy - 45, vcx + 142, vcy - 72, vcx + 148, "SHOTCRETE tp", align="start", font_size=7.6)

        # --- 3. SOLUCIÓN BARCELONA (3 ANDENES / 2 VÍAS CENTRALES) ---
        elif idx == 2:
            surf_y = cy + 98
            c.line(cx + 28, surf_y, cx + card_w - 28, surf_y, stroke="#111111", sw=1.2, dash=[6, 3])
            c.text(cx + 34, surf_y - 11, "BARCELONA SOLUTION · SEPARATED FLOW", size=8.0, color="#444444", font_kind="mono")
            bx, by, bw, bh = cx + 44, cy + 168, 406, 174
            # Bóveda / Cajón ancho para 3 andenes y 2 vías
            c.rect(bx, by, bw, bh, fill="#FFFFFF", stroke="#111111", sw=1.8, rx=22)
            c.hatch_rect(bx, by, 14, bh, spacing=7, stroke="#D4D4D8")
            c.hatch_rect(bx + bw - 14, by, 14, bh, spacing=7, stroke="#D4D4D8")
            c.rect(bx + 14, by + 14, bw - 28, bh - 28, fill="#FFFFFF", stroke="#111111", sw=1.2, rx=14)
            floor_y = by + bh - 14
            # 2 Andenes laterales (Descenso / Alighting) + 1 Andén central isla (Ascenso / Boarding)
            c.rect(bx + 14, floor_y - 22, 68, 22, fill="#E4E4E7", stroke="#111111", sw=1.2)
            c.rect(mid - 40, floor_y - 22, 80, 22, fill="#D4D4D8", stroke="#111111", sw=1.2)
            c.rect(bx + bw - 82, floor_y - 22, 68, 22, fill="#E4E4E7", stroke="#111111", sw=1.2)
            c.text(bx + 48, floor_y - 11, "ALIGHT", size=7.2, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)
            c.text(mid, floor_y - 11, "BOARD (ISL)", size=7.2, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)
            c.text(bx + bw - 48, floor_y - 11, "ALIGHT", size=7.2, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)
            _draw_track_pair_monochrome(c, mid - 86, mid + 86, floor_y)
            c.dim_h(bx + 14, bx + 82, by - 16, "W_lat", by + 14, by + 14)
            c.dim_h(mid - 40, mid + 40, by - 16, "W_isl", by + 14, by + 14)
            c.dim_h(bx, bx + bw, by + bh + 34, "W_bcn = 2·W_lat + 2·Wt + W_isl", by + bh, by + bh)
            c.dim_v(by, by + bh, bx + bw + 14, "Hb", bx + bw, bx + bw)

        # --- 4. TÚNEL PROFUNDO (ESCUDO TBM + LUMBRERA) ---
        elif idx == 3:
            surf_y = cy + 92
            c.line(cx + 28, surf_y, cx + card_w - 28, surf_y, stroke="#111111", sw=1.2, dash=[6, 3])
            c.text(cx + 34, surf_y - 11, "SURFACE ±0.00 · DEEP STRATA (-35/-75 m)", size=8.0, color="#444444", font_kind="mono")
            # Lumbrera vertical de acceso / ventilación
            c.rect(mid - 26, surf_y, 52, 82, fill="#F4F4F5", stroke="#111111", sw=1.2)
            c.line(mid, surf_y, mid, surf_y + 82, stroke="#767676", sw=0.8, dash=[4, 3])
            c.text(mid + 32, surf_y + 38, "SHAFT S_v", size=7.8, color="#444444", font_kind="mono")
            # Anillo circular TBM (De y Di)
            tcx, tcy = mid, cy + 278
            c.circle(tcx, tcy, 108, fill="#E4E4E7", stroke="#111111", sw=1.8)
            c.circle(tcx, tcy, 92, fill="#FFFFFF", stroke="#111111", sw=1.5)
            # Juntas radiales de dovelas prefabricadas (segments)
            for k in range(8):
                a = math.radians(k * 45 + 22.5)
                c.line(tcx + 92 * math.cos(a), tcy + 92 * math.sin(a), tcx + 108 * math.cos(a), tcy + 108 * math.sin(a), stroke="#444444", sw=1.0)
            # Ejes del escudo
            c.line(tcx - 122, tcy, tcx + 122, tcy, stroke="#767676", sw=0.75, dash=[6, 3, 1.5, 3])
            c.line(tcx, tcy - 122, tcx, tcy + 122, stroke="#767676", sw=0.75, dash=[6, 3, 1.5, 3])
            # Losa interna + pasillo evacuación + cárcamo bombeo
            c.rect(tcx - 84, tcy + 34, 168, 12, fill="#F4F4F5", stroke="#111111", sw=1.2)
            c.rect(tcx - 26, tcy + 58, 52, 22, fill="#E4E4E7", stroke="#111111", sw=1.0)
            c.text(tcx, tcy + 69, "SUMP S2", size=7.2, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)
            _draw_track_pair_monochrome(c, tcx - 44, tcx + 44, tcy + 34)
            c.dim_h(tcx - 108, tcx + 108, tcy + 128, "De = Di + 2·ts", tcy, tcy)
            c.dim_h(tcx - 92, tcx + 92, tcy - 126, "Di (CLEAR)", tcy, tcy)
            c.detail_ref(tcx + 76, tcy - 72, 16, tcx + 114, tcy - 98, "DET B · KEYSTONE", align="start")

        # --- 5. SUPERFICIAL (AT-GRADE + PASARELA PEATONAL) ---
        elif idx == 4:
            grd_y = cy + 318
            # Pasarela peatonal superior con pórticos
            c.rect(cx + 88, cy + 132, 318, 22, fill="#F4F4F5", stroke="#111111", sw=1.4)
            c.text(mid, cy + 143, "PEDESTRIAN OVERPASS · PMR LIFT", size=8.0, color="#111111", font_kind="mono", weight="bold", anchor="middle", v_center=True)
            c.rect(cx + 104, cy + 154, 16, grd_y - (cy + 154), fill="#FFFFFF", stroke="#111111", sw=1.3)
            c.rect(cx + card_w - 120, cy + 154, 16, grd_y - (cy + 154), fill="#FFFFFF", stroke="#111111", sw=1.3)
            # Pórtico catenaria
            c.line(cx + 134, cy + 206, cx + card_w - 134, cy + 206, stroke="#444444", sw=1.2)
            # Pantallas acústicas / confinamiento
            c.rect(cx + 68, grd_y - 46, 10, 46, fill="#D4D4D8", stroke="#111111", sw=1.2)
            c.rect(cx + card_w - 78, grd_y - 46, 10, 46, fill="#D4D4D8", stroke="#111111", sw=1.2)
            # Superficie y cama de balasto Hb
            c.line(cx + 30, grd_y, cx + card_w - 30, grd_y, stroke="#111111", sw=2.0)
            c.hatch_rect(cx + 30, grd_y, card_w - 60, 22, spacing=9, stroke="#D4D4D8")
            c.polygon([(cx + 136, grd_y), (cx + 148, grd_y - 14), (cx + card_w - 148, grd_y - 14), (cx + card_w - 136, grd_y)], fill="#E4E4E7", stroke="#111111", sw=1.1)
            # Andenes laterales superficiales
            c.rect(cx + 80, grd_y - 24, 52, 24, fill="#FFFFFF", stroke="#111111", sw=1.2)
            c.rect(cx + card_w - 132, grd_y - 24, 52, 24, fill="#FFFFFF", stroke="#111111", sw=1.2)
            _draw_track_pair_monochrome(c, mid - 54, mid + 54, grd_y - 14)
            c.dim_h(cx + 68, cx + card_w - 68, grd_y + 42, "W_row = 2·Wt + 2·W_lat + 2·S1", grd_y, grd_y)
            c.dim_v(cy + 154, grd_y - 14, cx + card_w - 46, "Hc", cx + card_w - 120, cx + card_w - 148)
            c.callout(cx + 73, grd_y - 36, cx + 48, grd_y - 68, cx + 38, "BARRIER", align="end", font_size=7.6)

        # --- 6. VIADUCTO ELEVADO (TRABE CAJÓN + PILA CENTRAL) ---
        else:
            grd_y = cy + 372
            deck_y = cy + 206
            # Marquesina superior ligera
            c.polyline([(cx + 96, cy + 126), (mid, cy + 102), (cx + card_w - 96, cy + 126)], stroke="#111111", sw=1.5)
            c.line(cx + 114, cy + 122, cx + 114, deck_y, stroke="#444444", sw=1.0)
            c.line(cx + card_w - 114, cy + 122, cx + card_w - 114, deck_y, stroke="#444444", sw=1.0)
            # Tablero y parapetos en voladizo
            c.rect(cx + 72, deck_y, card_w - 144, 16, fill="#FFFFFF", stroke="#111111", sw=1.6)
            c.rect(cx + 72, deck_y - 18, 8, 18, fill="#D4D4D8", stroke="#111111", sw=1.1)
            c.rect(cx + card_w - 80, deck_y - 18, 8, 18, fill="#D4D4D8", stroke="#111111", sw=1.1)
            # Andenes en viaducto
            c.rect(cx + 82, deck_y - 16, 48, 16, fill="#E4E4E7", stroke="#111111", sw=1.1)
            c.rect(cx + card_w - 130, deck_y - 16, 48, 16, fill="#E4E4E7", stroke="#111111", sw=1.1)
            _draw_track_pair_monochrome(c, mid - 52, mid + 52, deck_y)
            # Trabe cajón postensada trapezoidal
            girder_pts = [(cx + 132, deck_y + 16), (cx + card_w - 132, deck_y + 16), (cx + card_w - 168, deck_y + 62), (cx + 168, deck_y + 62)]
            c.polygon(girder_pts, fill="#E4E4E7", stroke="#111111", sw=1.7)
            c.polygon([(cx + 164, deck_y + 24), (cx + card_w - 164, deck_y + 24), (cx + card_w - 178, deck_y + 52), (cx + 178, deck_y + 52)], fill="#FFFFFF", stroke="#111111", sw=1.1)
            # Pila central sismorresistente + aisladores elastoméricos + zapata
            c.rect(mid - 28, deck_y + 62, 56, 8, fill="#111111")
            c.rect(mid - 22, deck_y + 70, 44, grd_y - (deck_y + 70), fill="#F4F4F5", stroke="#111111", sw=1.6)
            c.hatch_rect(mid - 22, deck_y + 70, 44, grd_y - (deck_y + 70), spacing=8, stroke="#D4D4D8")
            c.line(cx + 30, grd_y, cx + card_w - 30, grd_y, stroke="#111111", sw=2.0)
            c.rect(mid - 56, grd_y, 112, 16, fill="#E4E4E7", stroke="#111111", sw=1.3)
            c.dim_h(cx + 72, cx + card_w - 72, cy + 414, "W_v = 2·Wt + 2·W_lat + 2·tw", deck_y, deck_y)
            c.dim_v(deck_y + 62, grd_y, mid + 66, "H_clear", mid + 28, mid + 28)
            c.callout(mid - 26, deck_y + 66, mid - 58, deck_y + 84, mid - 66, "SEISMIC ISOLATOR", align="end", font_size=7.6)

        # Nota base de cada sección
        c.text(cx + 12, cy + card_h - 16, "ALL DIMENSIONS SYMBOLIC · REF: TABLE BELOW", size=8.0, color="#767676", font_kind="mono")

    # Tabla de Variables y Fórmulas Relacionales (House Rule de dimensional-drawing)
    tx, ty, tw, th = px + 22, py + 554, pw - 44, 130
    c.rect(tx, ty, tw, th, fill="#FAFAFA", stroke="#111111", sw=1.3)
    c.rect(tx, ty, tw, 28, fill="#111111")
    c.text(tx + 14, ty + 14, "SPECIFICATION & PARAMETRIC FORMULA TABLE · DIMENSIONAL-DRAWING CONVENTIONS (MONOCHROME / VARIABLES OVER NUMBERS)", size=9.8, color="#FFFFFF", font_kind="mono", weight="bold", v_center=True)

    formulas = [
        ("G0 = 1435 mm", "Standard rail gauge · UIC"),
        ("De = Di + 2·ts", "TBM outer diameter (ARQ-04)"),
        ("W_box = 2·Wt + Wp + 2·tw", "Cut-and-cover width (ARQ-01)"),
        ("W_bcn = 2·W_lat + 2·Wt + W_isl", "Barcelona 3-platform span (ARQ-03)"),
        ("H_natm = R1 + R2 + ts", "NATM ovoid vault height (ARQ-02)"),
        ("H_clear ≥ +5.50 m", "Viaduct road clearance (ARQ-06)"),
        ("Wp ≥ 2·S1 + W_stair", "Island platform clear width"),
        ("W_row = 2·Wt + 2·W_lat + 2·S1", "Surface ROW corridor (ARQ-05)"),
    ]
    col_width = tw / 4.0
    for i, (eq, desc) in enumerate(formulas):
        col_i = i % 4
        row_i = i // 4
        fx = tx + 18 + col_i * col_width
        fy = ty + 52 + row_i * 44
        c.text(fx, fy, eq, size=10.5, color="#111111", font_kind="mono", weight="bold")
        c.text(fx, fy + 17, desc, size=9.2, color="#52525B", font_kind="sans")
        if col_i > 0 and row_i == 0:
            c.line(tx + col_i * col_width, ty + 28, tx + col_i * col_width, ty + th, stroke="#E4E4E7", sw=1.0)


def generate_standalone_html(svg_rel_name: str, html_path: Path) -> None:
    html_content = f"""<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SIMMA · Lámina Técnica Maestra de Rediseño (5 Paneles)</title>
<style>
  :root {{
    color-scheme: light;
    --bg: #f1f5f9;
    --bar: #0f172a;
    --text: #f8fafc;
    --accent: #0055a4;
  }}
  * {{ box-sizing: border-box; margin: 0; padding: 0; }}
  body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: #0f172a; display: flex; flex-direction: column; height: 100vh; }}
  header {{ background: var(--bar); color: var(--text); padding: 10px 18px; display: flex; align-items: center; justify-content: space-between; gap: 12px; border-bottom: 2px solid var(--accent); }}
  header h1 {{ font-size: 14px; font-weight: 700; letter-spacing: 0.02em; }}
  header span {{ font-family: Consolas, monospace; font-size: 11px; color: #94a3b8; }}
  .controls {{ display: flex; gap: 8px; flex-wrap: wrap; }}
  button, a.btn {{ background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 6px; padding: 6px 11px; font-size: 12px; font-weight: 600; cursor: pointer; text-decoration: none; }}
  button:hover, a.btn:hover {{ background: #334155; }}
  main {{ flex: 1; overflow: auto; padding: 18px; display: flex; justify-content: center; align-items: flex-start; }}
  .board-wrap {{ background: #ffffff; border: 1px solid #cbd5e1; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.12); transform-origin: top center; transition: transform 0.15s ease; }}
  .board-wrap img {{ display: block; width: 100%; max-width: 1920px; height: auto; }}
</style>
</head>
<body>
<header>
  <div>
    <h1>SIMMA · Lámina Técnica Maestra de Rediseño (Material Rodante, Mapa 45°/90°, Interfaz, Estación y Cortes Dimensionales)</h1>
    <span>DOC. ID: SIMMA-TD-2026-01 · CONVENCIÓN ISO-128 &amp; enesozturk/dimensional-drawing</span>
  </div>
  <div class="controls">
    <button type="button" onclick="setZoom(0.6)">Ajustar</button>
    <button type="button" onclick="setZoom(1.0)">100%</button>
    <button type="button" onclick="setZoom(1.5)">150%</button>
    <a class="btn" href="{svg_rel_name}" download>Descargar SVG</a>
    <a class="btn" href="lamina_rediseno_metro.png" download>Descargar PNG</a>
  </div>
</header>
<main>
  <div class="board-wrap" id="boardWrap">
    <img src="{svg_rel_name}" alt="Lámina Técnica Maestra de Rediseño SIMMA">
  </div>
</main>
<script>
  function setZoom(z) {{
    document.getElementById('boardWrap').style.transform = 'scale(' + z + ')';
  }}
</script>
</body>
</html>
"""
    html_path.write_text(html_content, encoding="utf-8")


def main() -> None:
    CARTOGRAFIA_DIR.mkdir(parents=True, exist_ok=True)
    canvas = BoardCanvas(WIDTH, HEIGHT, SUPERSAMPLE)
    draw_outer_cad_frame(canvas)
    draw_panel_trains(canvas)
    draw_panel_interface(canvas)
    draw_panel_network_map(canvas)
    draw_panel_station_plan(canvas)
    draw_panel_line_architecture(canvas)

    svg_path = CARTOGRAFIA_DIR / "lamina_rediseno_metro.svg"
    png_path = CARTOGRAFIA_DIR / "lamina_rediseno_metro.png"
    html_path = CARTOGRAFIA_DIR / "lamina_rediseno_metro.html"

    canvas.save(svg_path, png_path)
    generate_standalone_html("lamina_rediseno_metro.svg", html_path)
    print(f"Generado SVG:  {svg_path}")
    print(f"Generado PNG:  {png_path}")
    print(f"Generado HTML: {html_path}")


if __name__ == "__main__":
    main()
