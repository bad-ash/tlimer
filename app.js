const $ = (selector) => document.querySelector(selector);
const trackerForm = $("#timer-form");
const timerButton = $("#timer-button");
const timerAlternate = $("#timer-alternate");
const timerReset = $("#timer-reset");
const themePicker = $("#theme");
const entryDialog = $("#entry-dialog");
const entryForm = $("#entry-form");
const projectDialog = $("#project-dialog");
const projectForm = $("#project-form");
const reportDate = $("#report-date");
const plannerDate = $("#planner-date");
const plannerEditor = $("#planner-note");
const plannerRetry = $("#planner-retry");
const dateLabel = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const shortDay = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
const localClock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

let data = { projects: [], entries: [], theme: document.documentElement.dataset.theme };
let activeTimer = null;
let loaded = false;
let busy = false;
let revision = 0;
let reportDay = null;
let weekOffset = 0;
let editingEntry = null;
let editingProject = null;
let renderedDay;
let dailyRows = [];
let weeklyRows = [];
let plannerDay = "";
let plannerNote = null;
let plannerLoad = 0;
let plannerSave = null;
let plannerSaveTimer;
let plannerFailure = null;
let plannerUnconfirmed = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function setButtonIcon(button, icon, label) {
  button.querySelector("use").setAttribute("href", "#icon-" + icon);
  button.setAttribute("aria-label", label);
  button.title = label;
}

function actionButton(icon, label, action, className = "quiet") {
  const button = element("button", undefined, className);
  button.type = "button";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.append(document.createElementNS(svg.namespaceURI, "use"));
  button.append(svg);
  setButtonIcon(button, icon, label);
  button.addEventListener("click", action);
  return button;
}

function formatDuration(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, "0")).join(":");
}

function startOfDay(date = new Date()) {
  const day = new Date(date);
  day.setHours(0, 0, 0, 0);
  return day;
}

function addDays(date, days) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return startOfDay(result);
}

function startOfWeek(date) {
  return addDays(date, -((date.getDay() + 6) % 7));
}

function localInputValue(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return String(date.getFullYear()).padStart(4, "0") + "-" + pad(date.getMonth() + 1)
    + "-" + pad(date.getDate()) + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes())
    + ":" + pad(date.getSeconds());
}

function readLocalTime(input, original) {
  const value = input.value.length === 16 ? input.value + ":00" : input.value;
  if (original !== undefined && value === localInputValue(original)) return original;
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp) || localInputValue(timestamp) !== value) {
    throw new Error("Choose a valid date and time in your local timezone.");
  }
  return timestamp;
}

function projectName(id) {
  return data.projects.find((project) => project.id === id)?.name ?? "No project";
}

function projectOptions(select, selected, allowArchived = false) {
  const options = [new Option("No project", "")];
  for (const project of data.projects) {
    if (project.archived_at === null || (allowArchived && String(project.id) === String(selected))) {
      const suffix = project.archived_at === null ? "" : " (archived)";
      options.push(new Option(project.name + suffix, project.id));
    }
  }
  select.replaceChildren(...options);
  select.value = String(selected ?? "");
  if (select.selectedIndex < 0) select.value = "";
}

function updateClock() {
  let elapsed = 0;
  if (activeTimer) {
    elapsed = activeTimer.elapsed_work_ms;
    if (!activeTimer.is_break) elapsed += Math.max(0, Date.now() - activeTimer.started_at);
  }
  $("#elapsed").textContent = formatDuration(elapsed);
  if (renderedDay !== +startOfDay()) renderPeriods();
}

function renderTimer() {
  const paused = !!activeTimer?.is_break;
  timerButton.disabled = busy || !loaded;
  if (paused) setButtonIcon(timerButton, "play", "Resume timer");
  else if (activeTimer) setButtonIcon(timerButton, "stop", "Stop timer");
  else setButtonIcon(timerButton, "play", "Start timer");
  timerAlternate.hidden = !activeTimer;
  timerAlternate.disabled = busy;
  if (paused) setButtonIcon(timerAlternate, "stop", "Stop timer");
  else setButtonIcon(timerAlternate, "pause", "Pause timer");
  timerReset.hidden = !activeTimer;
  timerReset.disabled = busy;
  $("#timer-state").textContent = paused ? "Timer paused" : activeTimer ? "Timer running" : "Ready to track";
  trackerForm.elements.description.disabled = !!activeTimer || busy || !loaded;
  trackerForm.elements.project_id.disabled = !!activeTimer || busy || !loaded;
  projectOptions(trackerForm.elements.project_id,
    activeTimer ? activeTimer.project_id : trackerForm.elements.project_id.value, !!activeTimer);
  updateClock();
}

function renderTheme() {
  document.documentElement.dataset.theme = data.theme;
  themePicker.value = data.theme;
  themePicker.disabled = busy || !loaded;
}

function recordsInPeriod(start, end) {
  return data.entries
    .filter((entry) => entry.ended_at !== null && entry.started_at < end && entry.ended_at > start)
    .map((entry) => ({
      entry,
      start: Math.max(entry.started_at, start),
      end: Math.min(entry.ended_at, end),
    }));
}

function timeRange(row, includeDate) {
  const { start, end } = row;
  const firstDay = includeDate ? shortDay.format(start) + ", " : "";
  const lastDay = includeDate && +startOfDay(start) !== +startOfDay(end) ? shortDay.format(end) + ", " : "";
  return firstDay + localClock.format(start) + " – " + lastDay + localClock.format(end);
}

function entryRow(row, includeDate) {
  const { entry, start, end } = row;
  const name = entry.description || "Untitled entry";
  const details = element("div", undefined, "entry-main");
  const time = timeRange(row, includeDate);
  const meta = entry.is_break ? time : projectName(entry.project_id) + " · " + time;
  details.append(element("strong", name), element("div", meta, "entry-meta"));
  const actions = element("div", undefined, "row-actions");
  actions.append(
    actionButton("edit", "Edit " + name, () => openEntry(entry)),
    actionButton("trash", "Delete " + name, () => deleteEntry(entry), "danger"),
  );
  const item = element("li");
  item.append(details, element("span", formatDuration(end - start), "row-duration"), actions);
  return item;
}

function renderEntryList(period, rows, includeDate = false) {
  $("#" + period + "-entries").replaceChildren(...rows.map((row) => entryRow(row, includeDate)));
  $("#" + period + "-empty").hidden = rows.length > 0;
}

function renderBreakdown(list, rows) {
  const byProject = new Map();
  let workTime = 0;
  let breakTime = 0;
  for (const { entry, start, end } of rows) {
    const duration = end - start;
    if (entry.is_break) {
      breakTime += duration;
    } else {
      workTime += duration;
      const id = entry.project_id;
      byProject.set(id, (byProject.get(id) ?? 0) + duration);
    }
  }
  const projectRows = [...byProject].sort((a, b) => b[1] - a[1]).map(([id, ms]) => {
    const item = element("li");
    item.append(element("span", projectName(id)), element("span", formatDuration(ms), "row-duration"));
    return item;
  });
  if (breakTime) {
    const item = element("li", undefined, "break-total");
    item.append(element("span", "Breaks"), element("span", formatDuration(breakTime), "row-duration"));
    projectRows.push(item);
  }
  list.replaceChildren(...projectRows);
  return formatDuration(workTime);
}

function renderPeriods() {
  const today = startOfDay();
  renderedDay = +today;
  $("#today-date").textContent = dateLabel.format(today);
  const todayRows = recordsInPeriod(+today, +addDays(today, 1));
  $("#today-total").textContent = renderBreakdown($("#today-breakdown"), todayRows);
  $("#today-breakdown-card").hidden = todayRows.length === 0;
  renderEntryList("today", todayRows);

  const day = reportDay ?? today;
  reportDate.max = localInputValue(+today).slice(0, 10);
  reportDate.value = localInputValue(+day).slice(0, 10);
  $("#next-day").disabled = day >= today;
  $("#current-day").disabled = day >= today;
  dailyRows = reportDay ? recordsInPeriod(+day, +addDays(day, 1)) : todayRows;
  $("#day-total").textContent = renderBreakdown($("#day-breakdown"), dailyRows);
  renderEntryList("day", dailyRows);
  $("#export-day").disabled = dailyRows.length === 0;

  const week = addDays(startOfWeek(today), weekOffset * 7);
  $("#week-range").textContent = shortDate.formatRange(week, addDays(week, 6));
  $("#next-week").disabled = weekOffset === 0;
  $("#this-week").disabled = weekOffset === 0;
  weeklyRows = recordsInPeriod(+week, +addDays(week, 7));
  $("#week-total").textContent = renderBreakdown($("#project-breakdown"), weeklyRows);
  renderEntryList("week", weeklyRows, true);
  $("#export").disabled = weeklyRows.length === 0;
}

function selectReportDay(day) {
  reportDay = day < startOfDay() ? day : null;
  renderPeriods();
}

function renderProjects() {
  const active = [];
  const archived = [];
  for (const project of data.projects) {
    const isArchived = project.archived_at !== null;
    const row = element("li", undefined, "project-row");
    const name = element("strong", project.name, "entry-main");
    const actions = element("div", undefined, "row-actions");
    actions.append(
      actionButton("edit", "Rename " + project.name, () => openProject(project)),
      actionButton(isArchived ? "restore" : "archive", (isArchived ? "Restore " : "Archive ") + project.name, () => run(
        { action: isArchived ? "restore-project" : "archive-project", id: project.id }, "Project saved.",
      )),
    );
    row.append(name, actions);
    (isArchived ? archived : active).push(row);
  }
  $("#active-projects").replaceChildren(...active);
  $("#projects-empty").hidden = active.length > 0;
  $("#archived-projects ul").replaceChildren(...archived);
  $("#archived-projects").hidden = archived.length === 0;
}

function applyState(value) {
  const previous = activeTimer;
  data = value;
  activeTimer = data.entries.find((entry) => entry.ended_at === null) ?? null;
  if (activeTimer) {
    trackerForm.elements.description.value = activeTimer.description;
  } else if (previous) {
    trackerForm.elements.description.value = "";
  }
  loaded = true;
  $("#add-entry").disabled = false;
  $("#add-project").disabled = false;
  renderTimer();
  renderTheme();
  renderPeriods();
  renderProjects();
}

function notice(message = "", isError = false) {
  const banner = $("#status");
  banner.textContent = message;
  banner.hidden = !message;
  banner.classList.toggle("notice-error", isError);
}

function formError(form, message = "") {
  const error = form.querySelector(".form-error");
  error.textContent = message;
  error.hidden = !message;
}

async function request(url, options) {
  const response = await fetch(url, options);
  const value = await response.json();
  if (!response.ok) {
    const error = new Error(value.error);
    error.status = response.status;
    error.details = value;
    throw error;
  }
  return value;
}

function todayKey() {
  return localInputValue(Date.now()).slice(0, 10);
}

function plannerStatus(message, retryLabel = "") {
  const status = $("#planner-status");
  if (status.textContent !== message) status.textContent = message;
  status.classList.toggle("notice-error", !!retryLabel);
  plannerRetry.hidden = !retryLabel;
  if (retryLabel) setButtonIcon(plannerRetry, plannerFailure?.status === 409 ? "check" : "reset", retryLabel);
}

function plannerIsDirty() {
  return plannerNote && (plannerUnconfirmed || plannerEditor.value !== plannerNote.text);
}

async function savePlannerNote() {
  plannerStatus("Saving…");
  try {
    plannerNote = await request("/api/planner", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: plannerDay, text: plannerEditor.value, revision: plannerNote.revision }),
    });
    plannerUnconfirmed = false;
    plannerFailure = null;
    if (!plannerIsDirty()) plannerStatus(plannerNote.warning || "Saved");
    return true;
  } catch (error) {
    plannerFailure = error;
    plannerUnconfirmed = !error.status || error.status >= 500;
    if (error.status === 409) {
      plannerStatus("This note changed in another window. Select the check button to save your version.", "Save my version");
    } else {
      plannerStatus("Could not save this note.", "Retry save");
    }
    return false;
  }
}

async function flushPlanner() {
  clearTimeout(plannerSaveTimer);
  while (plannerSave || plannerIsDirty()) {
    if (!plannerSave) {
      if (plannerFailure?.status === 409) return false;
      plannerSave = savePlannerNote().finally(() => { plannerSave = null; });
    }
    if (!await plannerSave) return false;
  }
  return true;
}

async function selectPlannerDay(day) {
  plannerDate.value = day;
  if (day === plannerDay && plannerNote && !plannerEditor.disabled) return;
  const current = ++plannerLoad;
  plannerEditor.disabled = true;
  const saved = await flushPlanner();
  if (current !== plannerLoad) return;
  if (!saved) {
    plannerDate.value = plannerDay;
    plannerEditor.disabled = false;
    return;
  }
  plannerDay = day;
  plannerNote = null;
  plannerFailure = null;
  plannerEditor.value = "";
  plannerStatus("Loading…");
  try {
    const note = await request("/api/planner?date=" + encodeURIComponent(day));
    if (current !== plannerLoad) return;
    plannerNote = note;
    plannerEditor.value = note.text;
    plannerEditor.disabled = false;
    plannerStatus(note.revision ? "Saved" : "");
  } catch {
    if (current === plannerLoad) plannerStatus("Could not load this note.", "Retry load");
  }
}

async function refresh() {
  if (busy) return;
  const current = ++revision;
  try {
    const value = await request("/api/state");
    if (current === revision) applyState(value);
  } catch {
    if (current === revision) notice("Could not load your time entries. Check that tlimer is running and reload.", true);
  }
}

async function run(payload, success, dialog) {
  if (busy) return;
  busy = true;
  ++revision;
  renderTimer();
  renderTheme();
  const form = dialog?.querySelector("form");
  if (form) {
    formError(form);
    form.querySelector("button[type=submit]").disabled = true;
  }
  let refreshAfter = false;
  try {
    const value = await request("/api/change", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    applyState(value);
    dialog?.close();
    notice(value.warning || success, Boolean(value.warning));
  } catch (error) {
    const message = error.status ? error.message : "Could not confirm the save. Check that tlimer is running.";
    if (form && dialog.open) formError(form, message);
    else notice(message, true);
    refreshAfter = !error.status || error.status === 409;
  } finally {
    busy = false;
    renderTimer();
    renderTheme();
    if (form) form.querySelector("button[type=submit]").disabled = false;
    if (refreshAfter) refresh();
  }
}

function openEntry(entry = null) {
  editingEntry = entry;
  const isBreak = !!entry?.is_break;
  $("#entry-title").textContent = isBreak ? "Edit break" : entry ? "Edit time" : "Add time";
  $("#delete-entry").hidden = !entry;
  const end = Date.now();
  entryForm.elements.description.value = entry?.description ?? "";
  projectOptions(entryForm.elements.project_id, entry?.project_id, !!entry);
  for (const field of [entryForm.elements.description, entryForm.elements.project_id]) {
    field.closest("label").hidden = isBreak;
    field.disabled = isBreak;
  }
  entryForm.elements.started_at.value = localInputValue(entry?.started_at ?? end - 3600000);
  entryForm.elements.ended_at.value = localInputValue(entry?.ended_at ?? end);
  formError(entryForm);
  entryDialog.showModal();
}

function openProject(project = null) {
  editingProject = project;
  $("#project-title").textContent = project ? "Rename project" : "New project";
  projectForm.elements.name.value = project?.name ?? "";
  formError(projectForm);
  projectDialog.showModal();
}

function selectedProject(form) {
  return Number(form.elements.project_id.value) || null;
}

trackerForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (activeTimer?.is_break) {
    run({ action: "resume", id: activeTimer.id }, "Break saved. Timer resumed.");
  } else if (activeTimer) {
    run({ action: "stop", id: activeTimer.id }, "Time entry saved.");
  } else {
    run({
      action: "start",
      description: trackerForm.elements.description.value,
      project_id: selectedProject(trackerForm),
    }, "Timer started.");
  }
});

timerAlternate.addEventListener("click", () => {
  if (!activeTimer) return;
  if (activeTimer.is_break) run({ action: "stop", id: activeTimer.id }, "Break saved. Timer stopped.");
  else run({ action: "pause", id: activeTimer.id }, "Timer paused.");
});

timerReset.addEventListener("click", async () => {
  if (busy || !activeTimer) return;
  const id = activeTimer.id;
  if (window.confirm("Reset the timer and discard this session’s recorded work and breaks?")) {
    await run({ action: "reset", id }, "Timer reset.");
    if (!activeTimer) timerButton.focus();
  }
});

entryForm.addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const start = readLocalTime(entryForm.elements.started_at, editingEntry?.started_at);
    const end = readLocalTime(entryForm.elements.ended_at, editingEntry?.ended_at);
    if (end <= start) throw new Error("End must be after start.");
    run({
      action: editingEntry ? "edit-entry" : "add-entry",
      id: editingEntry?.id,
      description: entryForm.elements.description.value,
      project_id: selectedProject(entryForm),
      started_at: start,
      ended_at: end,
    }, "Time entry saved.", entryDialog);
  } catch (error) {
    formError(entryForm, error.message);
  }
});

projectForm.addEventListener("submit", (event) => {
  event.preventDefault();
  run({
    action: editingProject ? "rename-project" : "add-project",
    id: editingProject?.id,
    name: projectForm.elements.name.value,
  }, "Project saved.", projectDialog);
});

function deleteEntry(entry, dialog) {
  if (entry && !busy && window.confirm("Delete this time entry?")) {
    run({ action: "delete-entry", id: entry.id }, "Time entry deleted.", dialog);
  }
}

$("#delete-entry").addEventListener("click", () => deleteEntry(editingEntry, entryDialog));

function csvCell(value) {
  let text = String(value);
  if (/^\s*[=+\-@]|^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function exportReport(entries, period, filename) {
  const rows = [["Description", "Project", "Start in " + period + " (UTC)", "End in " + period + " (UTC)", "Duration (seconds)", "Type"]];
  for (const { entry, start, end } of entries) {
    rows.push([entry.description, entry.is_break ? "" : projectName(entry.project_id),
      new Date(start).toISOString(), new Date(end).toISOString(), (end - start) / 1000,
      entry.is_break ? "Break" : "Work"]);
  }
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$("#export-day").addEventListener("click", () => {
  exportReport(dailyRows, "day", "tlimer-daily-" + reportDate.value + ".csv");
});
$("#export").addEventListener("click", () => {
  const week = addDays(startOfWeek(startOfDay()), weekOffset * 7);
  exportReport(weeklyRows, "week", "tlimer-" + localInputValue(+week).slice(0, 10) + ".csv");
});

const pages = ["tracker", "planner", "day", "week", "projects"];
function showPage() {
  const requested = location.hash.slice(1);
  const page = pages.includes(requested) ? requested : "tracker";
  for (const id of pages) {
    document.getElementById(id).hidden = page !== id;
    const link = $("nav a[href='#" + id + "']");
    if (page === id) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (page === "planner" && !plannerDay) selectPlannerDay(todayKey());
  if (page !== "planner" && plannerIsDirty()) flushPlanner();
  if (!$("#status").classList.contains("notice-error")) notice();
}

$("#add-entry").addEventListener("click", () => openEntry());
$("#add-project").addEventListener("click", () => openProject());
themePicker.addEventListener("change", () => run({ action: "set-theme", theme: themePicker.value }, ""));
plannerDate.addEventListener("change", () => {
  if (plannerDate.validity.valid) selectPlannerDay(plannerDate.value);
  else plannerDate.value = plannerDay;
});
$("#planner-today").addEventListener("click", () => selectPlannerDay(todayKey()));
plannerEditor.addEventListener("input", () => {
  clearTimeout(plannerSaveTimer);
  if (plannerFailure?.status === 409) return;
  plannerStatus(plannerIsDirty() || plannerSave ? "Saving…" : plannerNote.revision ? "Saved" : "");
  plannerSaveTimer = setTimeout(flushPlanner, 350);
});
plannerRetry.addEventListener("click", () => {
  if (!plannerNote) {
    selectPlannerDay(plannerDay);
    return;
  }
  if (plannerFailure?.status === 409) {
    plannerNote.revision = plannerFailure.details.revision;
    plannerFailure = null;
  }
  flushPlanner();
});
const desktopHost = window.chrome?.webview;
if (desktopHost) {
  desktopHost.addEventListener("message", async (event) => {
    if (event.data === "tlimer:flush-planner") {
      const saved = await flushPlanner();
      desktopHost.postMessage(saved ? "tlimer:planner-saved" : "tlimer:planner-unsaved");
    }
  });
} else {
  window.addEventListener("beforeunload", (event) => {
    if (plannerSave || plannerIsDirty()) {
      flushPlanner();
      event.preventDefault();
      event.returnValue = true;
    }
  });
}
reportDate.addEventListener("change", () => {
  if (reportDate.validity.valid) selectReportDay(new Date(reportDate.value + "T00:00:00"));
  else renderPeriods();
});
$("#previous-day").addEventListener("click", () => selectReportDay(addDays(reportDay ?? startOfDay(), -1)));
$("#next-day").addEventListener("click", () => selectReportDay(addDays(reportDay ?? startOfDay(), 1)));
$("#current-day").addEventListener("click", () => selectReportDay(startOfDay()));
$("#previous-week").addEventListener("click", () => { weekOffset -= 1; renderPeriods(); });
$("#next-week").addEventListener("click", () => { weekOffset += 1; renderPeriods(); });
$("#this-week").addEventListener("click", () => { weekOffset = 0; renderPeriods(); });
for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => button.closest("dialog").close());
}
window.addEventListener("hashchange", showPage);
window.addEventListener("focus", refresh);

showPage();
renderTheme();
renderPeriods();
refresh();
setInterval(updateClock, 250);
