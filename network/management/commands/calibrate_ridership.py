from django.core.management.base import BaseCommand
from network.models import TransitLine
from network.ridership import calibrate_network_ridership, get_network_ridership_summary


class Command(BaseCommand):
    help = "Recalibra las afluencias y ocupaciones base de las 34 líneas para Ciudad de Ámbaro (35M hab.)."

    def handle(self, *args, **options):
        lines = list(TransitLine.objects.prefetch_related("line_stations__station").all())
        calibrate_network_ridership(lines, persist=True)
        summary = get_network_ridership_summary(lines)
        self.stdout.write(
            self.style.SUCCESS(
                f"Calibradas {summary['lines_count']} líneas: "
                f"{summary['total_annual_ridership_real_millions']}M viajes/año "
                f"({summary['system_daily_weekday_passengers']:,} pax/día laboral · "
                f"Cobertura {summary['total_coverage_pct']}% de 35M hab.)."
            )
        )
