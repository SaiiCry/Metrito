from django.core.management.base import BaseCommand
from network.circular_layout import circularize_line_a_in_db, circularize_red_metro_json
from network.seed import RUTA_RED_JSON


class Command(BaseCommand):
    help = "Proyecta la Línea A (Circuito Periférico) en círculo perfecto estilo Metro de Moscú preservando el orden de sus paradas."

    def add_arguments(self, parser):
        parser.add_argument(
            "--update-cartografia",
            action="store_true",
            help="Aplica también la transformación circular directamente sobre cartografia/red_metro.json.",
        )

    def handle(self, *args, **options):
        if options.get("update_cartografia"):
            carto_res = circularize_red_metro_json(RUTA_RED_JSON)
            self.stdout.write(
                self.style.SUCCESS(
                    f"Cartografía {RUTA_RED_JSON.name} actualizada ({carto_res['stops_count']} paradas de Línea A, "
                    f"radio={carto_res['radius']} px, centro={carto_res['center']}, "
                    f"{carto_res['moved_stations_count']} estaciones y {carto_res['updated_tramos_count']} tramos actualizados)."
                )
            )

        res = circularize_line_a_in_db(persist=True)
        if not res:
            self.stdout.write(self.style.WARNING("No se encontró la Línea A en la base de datos."))
            return
        self.stdout.write(
            self.style.SUCCESS(
                f"Línea {res['line_code']} circularizada ({res['stops_count']} paradas en orden exacto, "
                f"radio={res['radius']} px, centro={res['center']}, {res['moved_stations_count']} estaciones ajustadas, "
                f"{res.get('adapted_branches_count', 0)} ramales adaptados)."
            )
        )
