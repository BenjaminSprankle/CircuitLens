#!/usr/bin/env python3
"""
Zero-dependency VSIX packager for CircuitLens using Python's built-in zipfile module.
Creates circuitlens-<version>.vsix in the extension root directory.
"""

from __future__ import annotations

import json
import os
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parent.parent

INCLUDE_FILES = [
    "package.json",
    "extension.js",
    "README.md",
    "LICENSE",
    "docs/map-simple-preview.png",
    "docs/hierarchy-diagram-preview.png",
]

INCLUDE_DIRS = [
    "src",
    "analyzer",
    "media",
]

CONTENT_TYPES_XML = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".css" ContentType="text/css"/>
  <Default Extension=".py" ContentType="text/plain"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".png" ContentType="image/png"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
  <Override PartName="/extension/LICENSE" ContentType="text/plain"/>
</Types>
"""


def build_manifest(pkg: dict) -> str:
    publisher = escape(pkg.get("publisher", "circuitlens-local"))
    name = escape(pkg.get("name", "circuitlens"))
    version = escape(pkg.get("version", "0.1.0"))
    display_name = escape(pkg.get("displayName", "CircuitLens"))
    description = escape(pkg.get("description", ""))
    engine = escape(pkg.get("engines", {}).get("vscode", "^1.85.0"))

    return f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{name}" Version="{version}" Publisher="{publisher}"/>
    <DisplayName>{display_name}</DisplayName>
    <Description xml:space="preserve">{description}</Description>
    <Tags>python,cpp,javascript,typescript,java,html,css,visualization,architecture,ast,circuit</Tags>
    <Categories>Visualization,Programming Languages</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{engine}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/>
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value=""/>
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>
  </Assets>
</PackageManifest>
"""


def pack() -> Path:
    pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    out_path = ROOT / f"{pkg['name']}-{pkg['version']}.vsix"

    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", CONTENT_TYPES_XML)
        zf.writestr("extension.vsixmanifest", build_manifest(pkg))

        for rel in INCLUDE_FILES:
            fp = ROOT / rel
            if not fp.exists():
                raise FileNotFoundError(f"Required package file missing: {fp}")
            zf.write(fp, arcname=f"extension/{rel}")

        for folder in INCLUDE_DIRS:
            base = ROOT / folder
            if not base.exists():
                continue
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = [d for d in dirnames if d != "__pycache__"]
                for fname in filenames:
                    if fname.endswith(".pyc"):
                        continue
                    full = Path(dirpath) / fname
                    rel_posix = full.relative_to(ROOT).as_posix()
                    zf.write(full, arcname=f"extension/{rel_posix}")

    print(f"Built {out_path}")
    return out_path


if __name__ == "__main__":
    pack()
