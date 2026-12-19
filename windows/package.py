import argparse
import hashlib
import os
import platform
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZIP_DEFLATED, ZipFile


WINDOWS_SOURCE = Path(__file__).resolve().parent
PROJECT = WINDOWS_SOURCE.parent
PYTHON_VERSION = "3.14.11"
PYTHON_URL = f"https://www.python.org/ftp/python/{PYTHON_VERSION}/python-{PYTHON_VERSION}-embed-amd64.zip"
PYTHON_SHA256 = "52b9775fe08eb7344068fb2ea161482cd78fdccbbe921603271cd60aaaec5964"
WEBVIEW_VERSION = "1.0.4314.35"
WEBVIEW_URL = (
    f"https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/{WEBVIEW_VERSION}/"
    f"microsoft.web.webview2.{WEBVIEW_VERSION}.nupkg"
)
WEBVIEW_SHA256 = "90778deb1b77e36292828b4b5833c9255c27533f40e0ddd55891ae718944edc4"


def extract_release(url, expected_hash, destination):
    with tempfile.TemporaryFile() as archive:
        with urlopen(url, timeout=60) as response:
            shutil.copyfileobj(response, archive)
        archive.seek(0)
        if hashlib.file_digest(archive, "sha256").hexdigest() != expected_hash:
            raise ValueError(f"Download did not match the expected SHA-256: {url}")
        archive.seek(0)
        with ZipFile(archive) as release:
            release.extractall(destination)


def make_package(output):
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    with tempfile.TemporaryDirectory(prefix="tlimer-package-") as temporary:
        stage = Path(temporary)
        app = stage / "tlimer"
        app.mkdir()
        extract_release(PYTHON_URL, PYTHON_SHA256, app / "python")
        sdk = stage / "webview2"
        extract_release(WEBVIEW_URL, WEBVIEW_SHA256, sdk)

        core = sdk / "lib/net462/Microsoft.Web.WebView2.Core.dll"
        forms = sdk / "lib/net462/Microsoft.Web.WebView2.WinForms.dll"
        subprocess.run(
            [
                compiler, "/nologo", "/target:winexe", "/platform:x64", "/optimize+",
                f"/out:{app / 'tlimer.exe'}", f"/win32icon:{WINDOWS_SOURCE / 'tlimer.ico'}",
                "/r:System.dll", "/r:System.Core.dll", "/r:System.Drawing.dll", "/r:System.Windows.Forms.dll",
                f"/r:{core}", f"/r:{forms}", WINDOWS_SOURCE / "Tlimer.cs",
            ],
            check=True,
        )
        for name in ("app.py", "app.js", "index.html", "style.css", "lime-clock.svg"):
            shutil.copyfile(PROJECT / name, app / name)
        for library in (core, forms, sdk / "runtimes/win-x64/native/WebView2Loader.dll"):
            shutil.copyfile(library, app / library.name)
        shutil.copyfile(sdk / "LICENSE.txt", app / "WebView2-LICENSE.txt")
        shutil.copyfile(WINDOWS_SOURCE / "README-portable.txt", app / "README.txt")

        with tempfile.NamedTemporaryFile(dir=output.parent, prefix="tlimer-", suffix=".tmp", delete=False) as handle:
            unfinished = Path(handle.name)
        try:
            with ZipFile(unfinished, "w", compression=ZIP_DEFLATED) as package:
                for file in sorted(app.rglob("*")):
                    if file.is_file():
                        package.write(file, file.relative_to(stage).as_posix())
            unfinished.rename(output)
        finally:
            unfinished.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description="Build a clean tlimer Windows x64 ZIP.")
    parser.add_argument("output", type=Path, help="Path to a new ZIP file.")
    args = parser.parse_args()
    output = args.output.resolve()
    if os.name != "nt" or platform.machine().lower() not in ("amd64", "x86_64"):
        parser.error("Run this with Python 3.11 or newer on x64 Windows.")
    if output.suffix.lower() != ".zip" or not output.parent.is_dir() or output.exists():
        parser.error("Choose a new .zip file in an existing directory.")
    try:
        make_package(output)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Could not build tlimer: {error}\n")
    print(output)


if __name__ == "__main__":
    main()
