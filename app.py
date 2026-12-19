import argparse
import errno
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import closing
from datetime import date
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parent
DATABASE = ROOT / "tlimer.sqlite3"
BACKUPS = ROOT / "backups"
LATEST = BACKUPS / "latest.sqlite3"
APPLICATION_ID = 0x544C494D
MAX_DATE = 253402300799999
THEMES = ("system", "light", "dark")
PLANNER_TEXT_LIMIT = 32768

SCHEMA = f"""
BEGIN;
PRAGMA application_id = {APPLICATION_ID};
PRAGMA user_version = 1;
CREATE TABLE projects (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    archived_at INTEGER
);
CREATE TABLE entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    description TEXT NOT NULL DEFAULT '',
    project_id INTEGER REFERENCES projects(id),
    started_at INTEGER NOT NULL,
    ended_at INTEGER CHECK (ended_at IS NULL OR ended_at > started_at)
);
CREATE UNIQUE INDEX one_running_timer ON entries ((ended_at IS NULL))
    WHERE ended_at IS NULL;
CREATE INDEX entries_started_at ON entries (started_at);
COMMIT;
"""


class RequestError(Exception):
    def __init__(self, message, status=400, **details):
        super().__init__(message)
        self.status = status
        self.details = details


def now():
    return time.time_ns() // 1_000_000


def connect():
    connection = sqlite3.connect(DATABASE)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def check_version(connection):
    app_id = connection.execute("PRAGMA application_id").fetchone()[0]
    version = connection.execute("PRAGMA user_version").fetchone()[0]
    if app_id != APPLICATION_ID or not 1 <= version <= 5:
        raise ValueError("This is not a supported tlimer database.")
    return version


def initialize():
    with closing(connect()) as connection:
        version = connection.execute("PRAGMA user_version").fetchone()[0]
        objects = connection.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone()
        if version == 0 and not objects:
            connection.executescript(SCHEMA)
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            version = check_version(connection)
            if version == 1:
                connection.execute(
                    "ALTER TABLE entries ADD COLUMN is_break INTEGER NOT NULL DEFAULT 0 CHECK (is_break IN (0, 1))"
                )
                connection.execute(
                    "ALTER TABLE entries ADD COLUMN elapsed_work_ms INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_work_ms >= 0)"
                )
            if version < 3:
                connection.execute(
                    """CREATE TABLE appearance (
                       id INTEGER PRIMARY KEY CHECK (id = 1),
                       theme TEXT NOT NULL CHECK (theme IN ('system', 'light', 'dark'))
                    )"""
                )
                connection.execute("INSERT INTO appearance (id, theme) VALUES (1, 'system')")
            if version < 4:
                connection.execute("ALTER TABLE entries ADD COLUMN timer_session_id INTEGER")
                connection.execute(
                    "CREATE INDEX entries_timer_session ON entries (timer_session_id) WHERE timer_session_id IS NOT NULL"
                )
            if version < 5:
                connection.execute(
                    """CREATE TABLE planner_notes (
                        day TEXT PRIMARY KEY,
                        text TEXT NOT NULL,
                        revision INTEGER NOT NULL
                    )"""
                )
                connection.execute("PRAGMA user_version = 5")


def snapshot(source, destination):
    destination.parent.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as handle:
        temporary = Path(handle.name)
    try:
        with closing(sqlite3.connect(temporary)) as target:
            source.backup(target)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def restore(path):
    if not path.is_file() or path.resolve() == DATABASE.resolve():
        raise ValueError("Choose an existing tlimer backup file.")
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as source:
        check_version(source)
        if source.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError("The backup failed SQLite's integrity check.")
        if source.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("The backup contains broken project references.")
        existed = DATABASE.exists()
        with closing(connect()) as current:
            if existed:
                destination = BACKUPS / f"before-restore-{time.time_ns()}.sqlite3"
                snapshot(current, destination)
            source.backup(current)
    initialize()


def text_field(data, key, limit, required=False):
    value = data.get(key, "")
    if not isinstance(value, str) or len(value.strip()) > limit:
        raise RequestError(f"{key.capitalize()} must be at most {limit} characters.")
    value = value.strip()
    if required and not value:
        raise RequestError(f"{key.capitalize()} is required.")
    return value


def integer(data, key, low=1, high=MAX_DATE):
    value = data.get(key)
    if type(value) is not int or not low <= value <= high:
        raise RequestError(f"Invalid {key.replace('_', ' ')}.")
    return value


def entry_details(connection, data, existing_project=None):
    project = data.get("project_id")
    if project is not None:
        project = integer(data, "project_id")
        row = connection.execute(
            "SELECT archived_at FROM projects WHERE id = ?", (project,)
        ).fetchone()
        if row is None or (row["archived_at"] is not None and project != existing_project):
            raise RequestError("Choose an active project.")
    return text_field(data, "description", 160), project


def entry_times(data):
    start = integer(data, "started_at", 0)
    end = integer(data, "ended_at", 1)
    if end <= start:
        raise RequestError("End must be after start.")
    return start, end


def saved_theme(connection):
    return connection.execute("SELECT theme FROM appearance WHERE id = 1").fetchone()["theme"]


def state(connection):
    projects = connection.execute("SELECT * FROM projects ORDER BY name").fetchall()
    entries = connection.execute("SELECT * FROM entries ORDER BY started_at DESC, id DESC").fetchall()
    return {
        "projects": [dict(row) for row in projects],
        "entries": [dict(row) for row in entries],
        "theme": saved_theme(connection),
    }


def planner_day(value):
    try:
        if date.fromisoformat(value).isoformat() == value:
            return value
    except (TypeError, ValueError):
        pass
    raise RequestError("Choose a valid planner date.")


def planner_note(connection, day):
    note = connection.execute(
        "SELECT text, revision FROM planner_notes WHERE day = ?", (day,)
    ).fetchone()
    return dict(note) if note else {"text": "", "revision": 0}


def save_planner_note(connection, data):
    day = planner_day(data.get("date"))
    text = data.get("text")
    if not isinstance(text, str) or len(text) > PLANNER_TEXT_LIMIT:
        raise RequestError(f"Planner notes can contain up to {PLANNER_TEXT_LIMIT:,} characters.")
    try:
        text.encode("utf-8")
    except UnicodeError:
        raise RequestError("The planner note contains invalid text.") from None
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    expected = integer(data, "revision", low=0)
    current = planner_note(connection, day)
    if current["text"] == text:
        return current
    if current["revision"] != expected:
        raise RequestError("This note changed in another window.", 409, revision=current["revision"])

    revision = expected + 1
    connection.execute(
        """INSERT INTO planner_notes (day, text, revision) VALUES (?, ?, ?)
           ON CONFLICT(day) DO UPDATE SET text = excluded.text, revision = excluded.revision""",
        (day, text, revision),
    )
    return {"text": text, "revision": revision}


def transition_timer(connection, action, entry_id):
    entry = connection.execute(
        "SELECT * FROM entries WHERE id = ? AND ended_at IS NULL", (entry_id,)
    ).fetchone()
    if entry is None:
        raise RequestError("The timer has changed. Try again using its current state.", 409)

    if action == "reset":
        if entry["timer_session_id"] is None:
            connection.execute("DELETE FROM entries WHERE id = ?", (entry_id,))
        else:
            connection.execute("DELETE FROM entries WHERE timer_session_id = ?", (entry["timer_session_id"],))
        return

    paused = bool(entry["is_break"])
    if (paused and action == "pause") or (not paused and action == "resume"):
        raise RequestError("The timer is already paused." if paused else "The timer is already running.", 409)

    boundary = max(now(), entry["started_at"] + 1)
    description, project = entry["description"], entry["project_id"]
    connection.execute(
        "UPDATE entries SET ended_at = ?, description = ?, project_id = ?, elapsed_work_ms = 0 WHERE id = ?",
        (boundary, "Break" if paused else description, None if paused else project, entry_id),
    )
    if action != "stop":
        session_id = entry["timer_session_id"]
        if session_id is None:
            session_id = entry_id
            connection.execute("UPDATE entries SET timer_session_id = ? WHERE id = ?", (session_id, entry_id))
        elapsed = entry["elapsed_work_ms"]
        if not paused:
            elapsed += boundary - entry["started_at"]
        connection.execute(
            """INSERT INTO entries (description, project_id, started_at, is_break, elapsed_work_ms, timer_session_id)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (description, project, boundary, int(action == "pause"), elapsed, session_id),
        )


def change(connection, action, data):
    if action == "set-theme":
        theme = data.get("theme")
        if theme not in THEMES:
            raise RequestError("Choose System, Light, or Dark.")
        connection.execute("UPDATE appearance SET theme = ? WHERE id = 1", (theme,))
    elif action == "start":
        if connection.execute("SELECT 1 FROM entries WHERE ended_at IS NULL").fetchone():
            raise RequestError("A timer is already running.", 409)
        description, project = entry_details(connection, data)
        connection.execute(
            "INSERT INTO entries (description, project_id, started_at) VALUES (?, ?, ?)",
            (description, project, now()),
        )
    elif action in ("pause", "resume", "stop", "reset"):
        transition_timer(connection, action, integer(data, "id"))
    elif action == "add-entry":
        description, project = entry_details(connection, data)
        start, end = entry_times(data)
        connection.execute(
            "INSERT INTO entries (description, project_id, started_at, ended_at) VALUES (?, ?, ?, ?)",
            (description, project, start, end),
        )
    elif action in {"edit-entry", "delete-entry"}:
        entry_id = integer(data, "id")
        entry = connection.execute(
            "SELECT project_id, is_break FROM entries WHERE id = ? AND ended_at IS NOT NULL", (entry_id,)
        ).fetchone()
        if entry is None:
            raise RequestError("That completed entry could not be found.", 404)
        if action == "edit-entry":
            if entry["is_break"]:
                description, project = "Break", None
            else:
                description, project = entry_details(connection, data, entry["project_id"])
            start, end = entry_times(data)
            connection.execute(
                "UPDATE entries SET description = ?, project_id = ?, started_at = ?, ended_at = ? WHERE id = ?",
                (description, project, start, end, entry_id),
            )
        else:
            connection.execute("DELETE FROM entries WHERE id = ?", (entry_id,))
    elif action == "add-project":
        name = text_field(data, "name", 80, required=True)
        connection.execute("INSERT INTO projects (name) VALUES (?)", (name,))
    elif action in {"rename-project", "archive-project", "restore-project"}:
        project_id = integer(data, "id")
        if not connection.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise RequestError("That project could not be found.", 404)
        if action == "rename-project":
            name = text_field(data, "name", 80, required=True)
            connection.execute("UPDATE projects SET name = ? WHERE id = ?", (name, project_id))
        else:
            archived_at = now() if action == "archive-project" else None
            connection.execute("UPDATE projects SET archived_at = ? WHERE id = ?", (archived_at, project_id))
    else:
        raise RequestError("Unknown action.", 404)


FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/lime-clock.svg": ("lime-clock.svg", "image/svg+xml"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}


class AppServer(HTTPServer):
    def get_request(self):
        client, address = super().get_request()
        client.settimeout(3)
        return client, address


class Handler(BaseHTTPRequestHandler):
    def trusted_host(self):
        return self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"

    def reply(self, status, payload, content_type="application/json; charset=utf-8"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'")
        self.end_headers()
        self.wfile.write(payload)

    def json_reply(self, status, value):
        self.reply(status, json.dumps(value).encode())

    def do_GET(self):
        if not self.trusted_host():
            self.json_reply(403, {"error": "Use the tlimer address shown in the terminal."})
            return
        url = urlsplit(self.path)
        path = url.path
        if path == "/api/state":
            try:
                with closing(connect()) as connection:
                    self.json_reply(200, state(connection))
            except sqlite3.Error:
                self.json_reply(500, {"error": "Could not read the SQLite database."})
        elif path == "/api/planner":
            try:
                day = planner_day(parse_qs(url.query).get("date", [None])[0])
                with closing(connect()) as connection:
                    self.json_reply(200, planner_note(connection, day))
            except RequestError as error:
                self.json_reply(error.status, {"error": str(error)})
            except sqlite3.Error:
                self.json_reply(500, {"error": "Could not load the planner note."})
        elif path in FILES:
            filename, content_type = FILES[path]
            content = (ROOT / filename).read_bytes()
            if path == "/":
                try:
                    with closing(connect()) as connection:
                        theme = saved_theme(connection)
                    content = content.replace(b'data-theme="system"', f'data-theme="{theme}"'.encode(), 1)
                except sqlite3.Error:
                    pass  # The page can still load and report a database error.
            self.reply(200, content, content_type)
        else:
            self.json_reply(404, {"error": "Page not found."})

    def do_POST(self):
        try:
            if not self.trusted_host() or self.headers.get("Origin") != f"http://{self.headers.get('Host')}":
                raise RequestError("Request must come from the local tlimer app.", 403)
            if self.path not in ("/api/change", "/api/planner"):
                raise RequestError("Page not found.", 404)
            is_planner = self.path == "/api/planner"
            limit = PLANNER_TEXT_LIMIT * 6 + 1024 if is_planner else 8192
            if self.headers.get_content_type() != "application/json":
                raise RequestError("Expected JSON.")
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= limit:
                    raise ValueError
                data = json.loads(self.rfile.read(size))
            except (ValueError, UnicodeError):
                raise RequestError("Invalid request.") from None
            if not isinstance(data, dict):
                raise RequestError("Invalid request.")
            with closing(connect()) as connection:
                with connection:
                    connection.execute("BEGIN IMMEDIATE")
                    if is_planner:
                        response = save_planner_note(connection, data)
                    else:
                        change(connection, data.get("action"), data)
                if not is_planner:
                    response = state(connection)
                try:
                    snapshot(connection, LATEST)
                except (OSError, sqlite3.Error) as error:
                    print(f"Automatic backup failed: {error}", file=sys.stderr)
                    response["warning"] = "Changes saved. The automatic backup could not be updated."
            self.json_reply(200, response)
        except RequestError as error:
            self.json_reply(error.status, {"error": str(error), **error.details})
        except sqlite3.IntegrityError as error:
            print(error, file=sys.stderr)
            self.json_reply(409, {"error": "That change conflicts with an existing project or timer."})
        except sqlite3.Error as error:
            print(error, file=sys.stderr)
            self.json_reply(500, {"error": "Could not update the SQLite database."})


def tlimer_is_running(port):
    with closing(HTTPConnection("127.0.0.1", port, timeout=2)) as connection:
        try:
            connection.request("GET", "/")
            response = connection.getresponse()
            return response.status == 200 and b"<title>tlimer</title>" in response.read(2048)
        except (OSError, HTTPException):
            return False


def open_windows_browser(port):
    url = f"http://127.0.0.1:{port}/"
    try:
        subprocess.Popen(["explorer.exe", url])
    except OSError as error:
        print(f"Could not open a Windows browser. Open {url} directly. ({error})", file=sys.stderr)


def stop_when_parent_closes(server):
    sys.stdin.buffer.read(1)
    server.shutdown()


def serve(port, windows_browser=False, desktop_host=False):
    try:
        server = AppServer(("127.0.0.1", port), Handler)
    except OSError as error:
        if not (windows_browser and error.errno == errno.EADDRINUSE and tlimer_is_running(port)):
            raise
        open_windows_browser(port)
        return

    with server:
        initialize()
        print(f"tlimer is ready at http://127.0.0.1:{server.server_port}", flush=True)
        if windows_browser:
            open_windows_browser(server.server_port)
        if desktop_host:
            threading.Thread(target=stop_when_parent_closes, args=(server,), daemon=True).start()
        server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description="Run the local tlimer time tracker.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--backup", action="store_true", help="Save a timestamped backup.")
    mode.add_argument("--restore", type=Path, metavar="FILE", help="Restore a backup while tlimer is stopped.")
    mode.add_argument("--windows-browser", action="store_true", help="Open the local app in the Windows browser from WSL.")
    mode.add_argument("--desktop-host", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--port", type=int, default=8765, help="Local port (default: 8765).")
    args = parser.parse_args()
    try:
        if args.restore:
            restore(args.restore)
            print(f"Restored {DATABASE}")
        elif args.backup:
            initialize()
            destination = BACKUPS / f"manual-{time.time_ns()}.sqlite3"
            with closing(connect()) as connection:
                snapshot(connection, destination)
            print(destination)
        else:
            serve(args.port, args.windows_browser, args.desktop_host)
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f"tlimer: {error}\n")


if __name__ == "__main__":
    main()
