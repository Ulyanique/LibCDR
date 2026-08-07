#!/usr/bin/env python3
"""Correlate CorelDRAW 'file version' (in sample filename) with:
- RIFF form-type letter (root.dat or riffData.cdr)
- cdr:CoreVersion / cdr:AppVersion / cdr:BuildNumber from META-INF metadata.xml
- container layout (riffData.cdr vs root.dat, presence of dataFileList.dat)
"""
import glob
import re
import struct
import zipfile
from pathlib import Path


def find_riff(z: zipfile.ZipFile):
    for n in z.namelist():
        if n.endswith("root.dat"):
            return n, z.read(n)
        if n.endswith("riffData.cdr"):
            return n, z.read(n)
    return None, None


def form_letter(d):
    if d[:4] not in (b"RIFF", b"RIFX"):
        return "?"
    return d[8:12].decode("latin1", "replace")


def meta(z: zipfile.ZipFile):
    for n in z.namelist():
        if n.endswith("metadata.xml"):
            t = z.read(n).decode("utf-8", "replace")
            out = {}
            for k in ["CoreVersion", "AppVersion", "BuildNumber", "ProductVersion"]:
                m = re.search(rf"<(?:cdr:)?{k}>\s*([^<]*?)\s*</(?:cdr:)?{k}>", t)
                out[k] = m.group(1) if m else None
            return out
    return {}


def main():
    rows = []
    for p in sorted(glob.glob("samples/Лист*.cdr")):
        m = re.search(r"версия файла\s*([0-9.]+)", Path(p).name)
        ver = m.group(1) if m else "?"
        with zipfile.ZipFile(p) as z:
            n, d = find_riff(z)
            letter = form_letter(d)
            fs = any(x.endswith("dataFileList.dat") for x in z.namelist())
            md = meta(z)
        rows.append((ver, letter, md.get("CoreVersion"), md.get("AppVersion"),
                     md.get("BuildNumber"), md.get("ProductVersion"),
                     "riffData" if (n or "").endswith("riffData.cdr") else "root.dat",
                     "data/" if fs else "none"))
    # sort by CoreVersion numeric when possible
    def key(r):
        try:
            return float(r[2] or 0), float(r[1] or 0)
        except ValueError:
            return 999, 0
    rows.sort(key=key)
    print(f"{'filever':6} {'form':5} {'Core':7} {'App':6} {'Build':6} {'Prod':6} {'layout':9} {'data/'}")
    print("-" * 70)
    for r in rows:
        print(f"{r[0]:6} {r[1]:5} {str(r[2]):7} {str(r[3]):6} {str(r[4]):6} {str(r[5]):6} {r[6]:9} {r[7]}")


if __name__ == "__main__":
    main()
