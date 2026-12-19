# <img src="./lime-clock.svg" width="32" height="32" alt=""> tlimer

tlimer is a personal time tracker with a start, pause, and resume timer, editable time entries, projects, and weekly CSV reports.

Pause saves the work up to that point and freezes the timer. Resume logs the paused interval as a separate **Break** entry and continues the same description and project in a new work entry. Stopping while paused also saves the break. Breaks appear in the log and CSV and have their own weekly total. The work totals count the work entries.

**Reset timer** returns the timer to zero and discards the active session, including its work and break entries recorded with this version. Use **Delete** next to any saved entry in Today or Weekly summary to remove it individually.

## Run locally

Run `python3 app.py` in this directory, then open [127.0.0.1:8765](http://127.0.0.1:8765). Use Python 3.10 or newer with its standard SQLite module. The app listens on the loopback interface. Press Ctrl+C in the terminal to stop it. If the port is in use, pass `--port 8766` and open the address shown in the terminal.

Use the **Theme** menu to choose Light, Dark, or System. System follows your device setting. tlimer saves the choice in SQLite.

Open **Planner** to write a plain-text note for today. Pick another date to plan ahead or revisit a note. tlimer saves the text as you type and includes it in its SQLite backups.

## Windows desktop

Open `tlimer.exe` or its Desktop shortcut. The app opens in its own Windows window and stops its local server when you close it.

To build on x64 Windows, run `windows/build.ps1` in Windows PowerShell. It uses installed Windows Python 3.10 or newer, the Windows .NET Framework compiler, and Microsoft WebView2. The default output is `%LOCALAPPDATA%\tlimer`. Close tlimer before rebuilding.

To import existing data during the first build, create a snapshot with `python3 app.py --backup` and pass its Windows-accessible path as `-DatabaseSnapshot`. Further Windows changes are saved to the SQLite file beside `tlimer.exe`. The source database is a separate copy after migration.

To make a clean Windows x64 ZIP for sharing, run `py -3 windows/package.py tlimer-windows-x64.zip` with Windows Python 3.11 or newer. The ZIP bundles Python and creates a fresh SQLite database when first launched.

## Storage and recovery

- `tlimer.sqlite3` is created beside `app.py` on first run. It stores projects, entries, and the current timer. Running timers keep counting and paused timers stay paused across browser and app restarts.
- `backups/latest.sqlite3` is refreshed after each saved change. To keep a separate restore point, run `python3 app.py --backup`. This creates a timestamped snapshot in `backups/`.
- To restore, stop tlimer and run `python3 app.py --restore backups/latest.sqlite3`, or pass a different snapshot. tlimer verifies the backup and saves a separate copy of the current database before replacing its contents.
- With tlimer stopped, you can move the project directory to another location and launch it there. The database and backups move with it.

Reports use Monday–Sunday weeks in the browser's local timezone. A completed entry that crosses midnight or a week boundary contributes only the time within each period. Weekly exports contain the selected week's time slices, with UTC timestamps. Use SQLite snapshots for full recovery.
