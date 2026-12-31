#!/usr/bin/env python3
"""Macht aus den Symbolen der Weboberfläche (public/images/*.svg) Vector Drawables.

Aufruf: scripts/symbole.py archive trash …   (ohne Namen: alle vorhandenen neu erzeugen)
"""
import pathlib
import sys
import xml.etree.ElementTree as ET

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE = ROOT.parent / "public" / "images"
TARGET = ROOT / "app" / "src" / "main" / "res" / "drawable"

names = sys.argv[1:] or [p.stem[3:].replace("_", "-") for p in TARGET.glob("ic_*.xml") if not p.stem.startswith("ic_launcher")]


def circle(node):
    x, y, r = (float(node.get(k)) for k in ("cx", "cy", "r"))
    return f"M{x - r:g} {y:g}a{r:g} {r:g} 0 1 0 {2 * r:g} 0a{r:g} {r:g} 0 1 0 {-2 * r:g} 0z"


for name in names:
    svg = ET.parse(SOURCE / f"{name}.svg").getroot()
    paths = []
    for node in svg.iter():
        tag = node.tag.split("}")[-1]
        if tag not in ("path", "circle"):
            continue
        get = lambda key: node.get(key, svg.get(key))
        data = node.get("d") if tag == "path" else circle(node)
        lines = [f'        android:pathData="{data}"']
        if get("fill") not in (None, "none"):
            lines.append('        android:fillColor="#000000"')
        if get("stroke") not in (None, "none"):
            lines += [
                '        android:strokeColor="#000000"',
                f'        android:strokeWidth="{get("stroke-width") or 1}"',
                '        android:strokeLineCap="round"',
                '        android:strokeLineJoin="round"',
            ]
        paths.append("    <path\n" + "\n".join(lines) + " />\n")
    target = TARGET / f"ic_{name.replace('-', '_')}.xml"
    target.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:width="24dp"\n    android:height="24dp"\n'
        '    android:viewportWidth="24"\n    android:viewportHeight="24">\n' + "".join(paths) + "</vector>\n"
    )
