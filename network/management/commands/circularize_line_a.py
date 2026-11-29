from django.core.management.base import BaseCommand
from network.circular_layout import circularize_line_a_in_db


class Command(BaseCommand):
    help = "Proyecta la Línea A (Circuito Periférico) en círculo perfecto estilo Metro de Moscú preservando el orden de sus paradas."

    def handle(self, *args, **options):
        res = circularize_line_a_in_db(persist=True)
        if not res:
            self.stdout.write(self.style.WARNING("No se encontró la Línea A en la base de datos."))
            return
        self.stdout.write(
            self.style.SUCCESS(
                f"Línea {res['line_code']} circularizada ({res['stops_count']} paradas en orden exacto, "
                f"radio={res['radius']} px, centro={res['center']}, {res['moved_stations_count']} estaciones ajustadas)."
            )
        )
