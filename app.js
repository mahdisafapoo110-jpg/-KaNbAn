(() => {
  "use strict";

  const STORAGE_KEY = "kanban-board-tasks-v1";
  const statuses = ["todo", "doing", "done"];
  const labels = { todo: "برای انجام", doing: "در حال انجام", done: "انجام‌شده" };
  const dialog = document.querySelector("#task-dialog");
  const form = document.querySelector("#task-form");
  const titleInput = document.querySelector("#task-title");
  const noteInput = document.querySelector("#task-note");
  const statusInput = document.querySelector("#task-status");
  const dialogTitle = document.querySelector("#dialog-title");
  const submitButton = document.querySelector(".dialog-submit");
  const tasksByList = new Map(
    statuses.map((status) => [status, document.querySelector(`[data-list="${status}"]`)])
  );
  let tasks = loadTasks();
  let editingId = null;
  let draggedId = null;
  let authenticatedUser = null;
  let pendingPhone = "";

  function loadTasks() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) return [];
      const parsed = JSON.parse(saved);
      if (!Array.isArray(parsed)) throw new Error("ساختار داده‌های ذخیره‌شده معتبر نیست.");
      return parsed.filter((task) =>
        task &&
        typeof task.id === "string" &&
        typeof task.title === "string" &&
        typeof task.note === "string" &&
        statuses.includes(task.status)
      );
    } catch (error) {
      console.error("خواندن کارهای ذخیره‌شده ناموفق بود:", error);
      return [];
    }
  }

  function saveTasks() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
    } catch (error) {
      console.error("ذخیرهٔ کارها ناموفق بود:", error);
      window.alert("ذخیرهٔ کارها انجام نشد. فضای ذخیره‌سازی مرورگر را بررسی کنید.");
    }
    if (authenticatedUser) syncTasksToServer();
  }

  async function apiRequest(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      credentials: "same-origin"
    });
    let data = {};
    try { data = await response.json(); } catch (_) {}
    if (!response.ok) throw new Error(data.error || "درخواست انجام نشد.");
    return data;
  }

  async function syncTasksToServer() {
    try {
      await apiRequest("/api/tasks", { method: "PUT", body: JSON.stringify({ tasks }) });
    } catch (error) {
      console.error("همگام‌سازی کارها ناموفق بود:", error);
    }
  }

  async function loadAuthenticatedSession() {
    try {
      const me = await apiRequest("/api/auth/me");
      authenticatedUser = me.user;
      const response = await apiRequest("/api/tasks");
      tasks = response.tasks;
      saveLocalTasks();
      render();
      updateAccountButton();
    } catch (_) {
      authenticatedUser = null;
      updateAccountButton();
    }
  }

  function saveLocalTasks() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
    } catch (error) {
      console.error("ذخیرهٔ کارها ناموفق بود:", error);
    }
  }

  function updateAccountButton() {
    const button = document.querySelector("#account-button");
    button.textContent = authenticatedUser ? "ح" : "م";
    button.setAttribute("aria-label", authenticatedUser ? "حساب کاربری" : "ورود به حساب");
  }

  function toPersianNumber(value) {
    return String(value).replace(/\d/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]);
  }

  function createTaskId() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    return `task-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function render() {
    for (const [status, list] of tasksByList) {
      list.replaceChildren();
      const statusTasks = tasks.filter((task) => task.status === status);
      statusTasks.forEach((task) => list.append(createTaskCard(task)));
      document.querySelector(`[data-count="${status}"]`).textContent = toPersianNumber(statusTasks.length);
    }
    document.querySelector("#total-count").textContent = toPersianNumber(tasks.length);
  }

  function createTaskCard(task) {
    const card = document.createElement("article");
    card.className = "task-card";
    card.draggable = true;
    card.dataset.id = task.id;
    card.setAttribute("aria-label", `${task.title}، ${labels[task.status]}`);

    const top = document.createElement("div");
    top.className = "task-card-top";
    const title = document.createElement("h3");
    title.textContent = task.title;
    const actions = document.createElement("div");
    actions.className = "card-actions";

    const edit = document.createElement("button");
    edit.className = "card-action";
    edit.type = "button";
    edit.setAttribute("aria-label", `ویرایش ${task.title}`);
    edit.title = "ویرایش";
    edit.textContent = "✎";
    edit.addEventListener("click", () => openDialog(task));

    const remove = document.createElement("button");
    remove.className = "card-action delete";
    remove.type = "button";
    remove.setAttribute("aria-label", `حذف ${task.title}`);
    remove.title = "حذف";
    remove.textContent = "×";
    remove.addEventListener("click", () => deleteTask(task.id));

    actions.append(edit, remove);
    top.append(title, actions);
    card.append(top);
    if (task.note) {
      const note = document.createElement("p");
      note.textContent = task.note;
      card.append(note);
    }

    const move = document.createElement("div");
    move.className = "mobile-card-move";
    const statusIndex = statuses.indexOf(task.status);

    const previous = document.createElement("button");
    previous.type = "button";
    previous.className = "move-button";
    previous.textContent = "→ راست";
    previous.disabled = statusIndex === 0;
    previous.setAttribute("aria-label", `انتقال ${task.title} به ستون قبلی`);
    previous.addEventListener("click", () => moveTask(task.id, statuses[statusIndex - 1]));

    const next = document.createElement("button");
    next.type = "button";
    next.className = "move-button";
    next.textContent = "چپ ←";
    next.disabled = statusIndex === statuses.length - 1;
    next.setAttribute("aria-label", `انتقال ${task.title} به ستون بعدی`);
    next.addEventListener("click", () => moveTask(task.id, statuses[statusIndex + 1]));

    move.append(previous, next);
    card.append(move);

    card.addEventListener("dragstart", (event) => {
      draggedId = task.id;
      card.classList.add("is-dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", task.id);
    });
    card.addEventListener("dragend", () => {
      draggedId = null;
      card.classList.remove("is-dragging");
      document.querySelectorAll(".kanban-column.is-over").forEach((column) => column.classList.remove("is-over"));
    });
    return card;
  }

  function moveTask(id, status) {
    if (!statuses.includes(status)) return;
    tasks = tasks.map((task) => task.id === id ? { ...task, status } : task);
    saveTasks();
    render();
  }

  function openDialog(task = null, defaultStatus = "todo") {
    editingId = task ? task.id : null;
    dialogTitle.textContent = task ? "ویرایش کار" : "افزودن کار تازه";
    submitButton.textContent = task ? "ذخیرهٔ تغییرات" : "ذخیره کار";
    titleInput.value = task ? task.title : "";
    noteInput.value = task ? task.note : "";
    statusInput.value = task ? task.status : defaultStatus;
    dialog.showModal();
    titleInput.focus();
  }

  function closeDialog() {
    dialog.close();
  }

  function deleteTask(id) {
    const task = tasks.find((item) => item.id === id);
    if (!task || !window.confirm(`کار «${task.title}» حذف شود؟`)) return;
    tasks = tasks.filter((item) => item.id !== id);
    saveTasks();
    render();
  }

  document.querySelector("#add-task-button").addEventListener("click", () => openDialog());
  document.querySelectorAll("[data-add-status]").forEach((button) => {
    button.addEventListener("click", () => openDialog(null, button.dataset.addStatus));
  });
  document.querySelector("#close-dialog").addEventListener("click", closeDialog);
  document.querySelector("#cancel-dialog").addEventListener("click", closeDialog);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog();
  });

  const authDialog = document.querySelector("#auth-dialog");
  const authRequestForm = document.querySelector("#auth-request-form");
  const authVerifyForm = document.querySelector("#auth-verify-form");
  const phoneInput = document.querySelector("#phone-input");
  const otpInput = document.querySelector("#otp-input");
  const authError = document.querySelector("#auth-error");
  const verifyError = document.querySelector("#verify-error");

  function openAuthDialog() {
    authDialog.showModal();
    if (authenticatedUser) {
      document.querySelector("#auth-logged-in").hidden = false;
      document.querySelector("#auth-login-fields").hidden = true;
      document.querySelector("#auth-account-phone").textContent = authenticatedUser.phone;
    } else {
      document.querySelector("#auth-logged-in").hidden = true;
      document.querySelector("#auth-login-fields").hidden = false;
      authRequestForm.hidden = false;
      authVerifyForm.hidden = true;
      phoneInput.focus();
    }
  }

  document.querySelector("#account-button").addEventListener("click", openAuthDialog);
  document.querySelector("#close-auth").addEventListener("click", () => authDialog.close());
  authDialog.addEventListener("click", (event) => {
    if (event.target === authDialog) authDialog.close();
  });

  authRequestForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    authError.textContent = "";
    try {
      pendingPhone = phoneInput.value;
      await apiRequest("/api/auth/request", {
        method: "POST",
        body: JSON.stringify({ phone: pendingPhone })
      });
      authRequestForm.hidden = true;
      authVerifyForm.hidden = false;
      otpInput.focus();
    } catch (error) {
      authError.textContent = error.message;
    }
  });

  authVerifyForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    verifyError.textContent = "";
    try {
      const result = await apiRequest("/api/auth/verify", {
        method: "POST",
        body: JSON.stringify({ phone: pendingPhone, code: otpInput.value.trim() })
      });
      authenticatedUser = result.user;
      updateAccountButton();
      otpInput.value = "";
      authDialog.close();
      await loadAuthenticatedSession();
    } catch (error) {
      verifyError.textContent = error.message;
    }
  });

  document.querySelector("#back-to-phone").addEventListener("click", () => {
    authRequestForm.hidden = false;
    authVerifyForm.hidden = true;
    verifyError.textContent = "";
  });

  document.querySelector("#logout-button").addEventListener("click", async () => {
    try {
      await apiRequest("/api/auth/logout", { method: "POST", body: "{}" });
      authenticatedUser = null;
      updateAccountButton();
      authDialog.close();
    } catch (error) {
      console.error("خروج از حساب ناموفق بود:", error);
    }
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      titleInput.focus();
      return;
    }
    const note = noteInput.value.trim();
    const status = statuses.includes(statusInput.value) ? statusInput.value : "todo";
    if (editingId) {
      tasks = tasks.map((task) => task.id === editingId ? { ...task, title, note, status } : task);
    } else {
      tasks.push({ id: createTaskId(), title, note, status });
    }
    saveTasks();
    render();
    closeDialog();
  });

  document.querySelectorAll(".kanban-column").forEach((column) => {
    column.addEventListener("dragover", (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      column.classList.add("is-over");
    });
    column.addEventListener("dragleave", (event) => {
      if (!column.contains(event.relatedTarget)) column.classList.remove("is-over");
    });
    column.addEventListener("drop", (event) => {
      event.preventDefault();
      column.classList.remove("is-over");
      const id = event.dataTransfer.getData("text/plain") || draggedId;
      const status = column.dataset.status;
      if (!id || !statuses.includes(status)) return;
      tasks = tasks.map((task) => task.id === id ? { ...task, status } : task);
      saveTasks();
      render();
    });
  });

  render();
  loadAuthenticatedSession();
})();
