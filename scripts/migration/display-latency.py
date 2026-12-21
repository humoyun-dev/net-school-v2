"""Ikki monitorda bir xil raqam birinchi ko‘ringan kamera kadrlari orasidagi vaqt."""
import argparse
import csv
import json
import math
import sys
from fractions import Fraction
from pathlib import Path


def summarize(rows, fps, count, receivers, *, active_receivers=None, profile=None):
    if not (0 < fps <= 2000 and 1 <= count <= 1000 and 1 <= receivers <= 30):
        raise ValueError("Kamera tezligi, raqamlar yoki qurilmalar soni yaroqsiz")
    if active_receivers is not None and not (receivers <= active_receivers <= 30):
        raise ValueError("Faol oluvchilar soni o‘lchangan qurilmalar sonidan kam yoki 30 tadan ko‘p")
    frame_ms = Fraction(1000, fps)
    frames = [{} for _ in range(receivers)]
    for row in rows:
        if None in row or None in row.values():
            raise ValueError("Har qatorda to‘rtta ustun bo‘lishi kerak")
        pc, marker, source = (int(row[name]) for name in ("pc", "marker", "source_frame"))
        if not (1 <= pc <= receivers and 1 <= marker <= count and source >= 0):
            raise ValueError("Qurilma, raqam yoki manba kadri chegaradan tashqarida")
        if marker in frames[pc - 1]:
            raise ValueError("Qurilma va raqam takrorlangan")
        dest = int(row["display_frame"]) if row["display_frame"] else None
        if dest is not None and dest < source:
            raise ValueError("Talaba kadri manba kadridan oldin kelgan")
        frames[pc - 1][marker] = (source, dest)

    result = []
    for pc, observations in enumerate(frames, 1):
        if len(observations) != count:
            raise ValueError(f"{pc}-qurilmada qator yetishmaydi. Ko‘rinmagan kadr uchun ham qator kiriting")
        ordered = [observations[i] for i in range(1, count + 1)]
        sources = [source for source, _ in ordered]
        starts = [dest for _, dest in ordered if dest is not None]
        if sources != sorted(set(sources)) or starts != sorted(set(starts)):
            raise ValueError("Raqamlar kamera yozuvida ketma-ket kelishi kerak")
        delays = sorted((dest - source) * frame_ms for source, dest in ordered if dest is not None)
        p95 = delays[(95 * len(delays) + 99) // 100 - 1] if delays else None
        # O‘zgarish oldingi va birinchi ko‘ringan kadr oralig‘ida sodir bo‘lgan.
        lower = max(0, p95 - frame_ms) if delays else None
        upper = p95 + frame_ms if delays else None
        within_limit = None
        if len(delays) == count:
            if upper <= 150:
                within_limit = True
            elif lower > 150:
                within_limit = False
        result.append({
            "pc": pc, "seen": len(delays), "missing": count - len(delays),
            "p95_ms": round(float(p95), 2) if p95 is not None else None,
            "p95_lower_ms": math.floor(lower * 100) / 100 if delays else None,
            "p95_upper_ms": math.ceil(upper * 100) / 100 if delays else None,
            "max_ms": round(float(delays[-1]), 2) if delays else None,
            "within_150ms": within_limit,
        })
    return {"camera_fps": str(fps), "markers": count, "active_receivers": active_receivers,
            "profile": profile, "receivers": result}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", type=Path)
    parser.add_argument("--fps", type=Fraction, required=True)
    parser.add_argument("--markers", type=int, required=True)
    parser.add_argument("--receivers", type=int, required=True, help="Kamera bilan o‘lchangan qurilmalar soni")
    parser.add_argument("--active-receivers", type=int, help="Namoyishni ochgan barcha oluvchilar soni")
    parser.add_argument("--profile", choices=("720p/15", "1080p/30"), help="O‘qituvchi tanlagan profil")
    args = parser.parse_args()
    with args.csv.open(encoding="utf-8-sig", newline="") as file:
        rows = csv.DictReader(file)
        if rows.fieldnames != ["pc", "marker", "source_frame", "display_frame"]:
            raise ValueError("CSV ustunlarini yo‘riqnoma bo‘yicha yozing")
        print(json.dumps(summarize(rows, args.fps, args.markers, args.receivers,
                                   active_receivers=args.active_receivers, profile=args.profile), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, TypeError, ValueError, csv.Error) as error:
        sys.exit(str(error))
