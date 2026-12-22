/**
 * Employee Workspace Controller (TaskFlow UI — Cloud Firestore + Firebase Auth):
 * Real-time Employee Dashboard KPIs, My Tasks (view, filter, update status/progress, comment),
 * Task Details, Profile, and Settings.
 */
import { Storage } from './storage.js';
import { UI } from './common.js';
import { API } from './api.js';
import { Auth } from './auth.js';
import { Tasks } from './tasks.js';
import { Meet } from './meet.js';

let session = null;
let currentView = 'dashboard';
let currentTaskId = null;
let closeMobileDrawer = null;

let cachedTasks = [];
let cachedNotifications = [];
let dataReady = { tasks: false };

let activeViewCleanup = null;
const streamUnsubscribers = [];

function syncHeaderAndNav() {
  const counts = API.computeDashboardCounts([], cachedTasks);

  const myTasksBadge = document.getElementById('nav-tasks-count');
  if (myTasksBadge) myTasksBadge.textContent = String(counts.myTotalTasks);

  if (session) {
    const nameEls = document.querySelectorAll('[data-user-name]');
    for (let i = 0; i < nameEls.length; i++) {
      nameEls[i].textContent = session.name;
    }
    const metaEls = document.querySelectorAll('[data-user-meta]');
    for (let j = 0; j < metaEls.length; j++) {
      metaEls[j].textContent = session.designation || UI.formatRoleLabel(session.role);
    }
    const avatarEl = document.getElementById('topbar-avatar');
    if (avatarEl) {
      UI.applyAvatarToElement(avatarEl, session);
    }
  }

  const topbarProfileBtn = document.getElementById('topbar-profile-btn');
  if (topbarProfileBtn) {
    topbarProfileBtn.classList.toggle('is-active', currentView === 'profile');
  }

  const navBtns = document.querySelectorAll('.nav-item[data-view]');
  const activeNavKey = currentView === 'task-details' ? 'my-tasks' : currentView;
  for (let k = 0; k < navBtns.length; k++) {
    const view = navBtns[k].getAttribute('data-view');
    navBtns[k].classList.toggle('active', view === activeNavKey);
  }

  const titles = {
    dashboard: 'Dashboard',
    'my-tasks': 'My Tasks',
    meet: 'Meet',
    'task-details': 'Task Details',
    profile: 'Profile',
    settings: 'Settings'
  };
  const titleEl = document.getElementById('topbar-title');
  if (titleEl) {
    titleEl.textContent = titles[currentView] || 'Dashboard';
  }
}

function navigateTo(view, taskId) {
  currentView = view || 'dashboard';
  currentTaskId = taskId || null;

  const nextHash = '#' + currentView + (currentTaskId ? '&id=' + encodeURIComponent(currentTaskId) : '');
  if (window.location.hash !== nextHash) {
    window.location.hash = nextHash;
  }

  if (typeof closeMobileDrawer === 'function') {
    closeMobileDrawer();
  }
  renderCurrentView();
}

function parseHash() {
  const raw = (window.location.hash || '#dashboard').replace(/^#/, '');
  const parts = raw.split('&id=');
  let view = parts[0] || 'dashboard';
  const validViews = ['dashboard', 'my-tasks', 'meet', 'task-details', 'profile', 'settings'];
  if (validViews.indexOf(view) === -1) {
    view = 'dashboard';
  }
  currentView = view;
  currentTaskId = parts[1] ? decodeURIComponent(parts[1]) : null;
}

function findCachedTask(id) {
  for (let i = 0; i < cachedTasks.length; i++) {
    if (cachedTasks[i].id === id) return cachedTasks[i];
  }
  return null;
}

/* ---------------- Quick Update Modal ---------------- */
function openQuickUpdateModal(task) {
  const isCompletedLocked = task.status === 'Completed';
  const normalizedStatus = task.status === 'In Progress' || task.status === 'Review'
    ? 'In Progress'
    : task.status === 'Completed'
      ? 'Completed'
      : 'To Do';
  const statusOpts = Tasks.TASK_STATUSES.map(function (st) {
    return (
      '<option value="' +
      UI.escapeHtml(st) +
      '"' +
      (normalizedStatus === st ? ' selected' : '') +
      '>' +
      UI.escapeHtml(Tasks.getTaskStatusLabel(st)) +
      '</option>'
    );
  }).join('');

  const bodyHtml =
    '<form id="emp-quick-update-form">' +
      '<div style="margin-bottom:16px;">' +
        '<div class="mono" style="font-size:0.75rem; color:var(--text-muted); margin-bottom:4px;">' + UI.escapeHtml(task.taskCode || task.id) + '</div>' +
        '<div style="font-weight:600; font-size:1rem;">' + UI.escapeHtml(task.title) + '</div>' +
      '</div>' +
      (isCompletedLocked
        ? '<div class="form-info-box">This task is already Completed. You can still post comments below, or contact an administrator to reopen it.</div>'
        : '') +
      '<div id="emp-update-error" class="form-error-box hidden"></div>' +
      '<div class="form-group">' +
        '<label class="form-label" for="quick-status">Status</label>' +
        '<select id="quick-status" class="form-control"' + (isCompletedLocked ? ' disabled' : '') + '>' + statusOpts + '</select>' +
      '</div>' +
      '<div class="form-group">' +
        '<label class="form-label" for="quick-progress-num">Completion Percentage</label>' +
        '<div class="range-pair">' +
          '<input type="range" id="quick-progress-range" min="0" max="100" value="' + Number(task.progress || 0) + '" aria-label="Completion percentage slider"' + (isCompletedLocked ? ' disabled' : '') + '>' +
          '<input type="number" id="quick-progress-num" class="form-control mono" min="0" max="100" value="' + Number(task.progress || 0) + '"' + (isCompletedLocked ? ' disabled' : '') + '>' +
        '</div>' +
      '</div>' +
      '<div class="form-group">' +
        '<label class="form-label" for="quick-comment">Progress Comment (Optional)</label>' +
        '<textarea id="quick-comment" class="form-control" placeholder="Add an optional update or note for your administrator..."></textarea>' +
      '</div>' +
    '</form>';

  const footerHtml =
    '<button type="button" class="btn btn-secondary" id="quick-cancel-btn">Cancel</button>' +
    '<button type="submit" form="emp-quick-update-form" class="btn btn-primary">Save Update</button>';

  UI.openModal({
    title: 'Update Task Progress',
    bodyHtml,
    footerHtml,
    onMount: function (overlay) {
      overlay.querySelector('#quick-cancel-btn').addEventListener('click', UI.closeModal);
      const statusEl = overlay.querySelector('#quick-status');
      const rangeEl = overlay.querySelector('#quick-progress-range');
      const numEl = overlay.querySelector('#quick-progress-num');
      const errBox = overlay.querySelector('#emp-update-error');
      const submitBtn = overlay.querySelector('button[type="submit"]');

      rangeEl.addEventListener('input', function () {
        numEl.value = rangeEl.value;
      });
      numEl.addEventListener('input', function () {
        const v = Math.max(0, Math.min(100, parseInt(numEl.value || '0', 10)));
        rangeEl.value = isNaN(v) ? '0' : String(v);
      });
      statusEl.addEventListener('change', function () {
        if (statusEl.value === 'Completed') {
          rangeEl.value = '100';
          numEl.value = '100';
        }
      });

      overlay.querySelector('#emp-quick-update-form').addEventListener('submit', function (e) {
        e.preventDefault();
        errBox.classList.add('hidden');

        const nextStatus = statusEl.value;
        const nextProgress = numEl.value;
        const commentText = overlay.querySelector('#quick-comment').value.trim();

        const executeSave = async function () {
          if (submitBtn) submitBtn.disabled = true;
          if (!isCompletedLocked) {
            const res = await Tasks.updateTaskStatusAndProgress(task.id, nextStatus, nextProgress, session);
            if (!res.ok) {
              if (submitBtn) submitBtn.disabled = false;
              errBox.textContent = res.error;
              errBox.classList.remove('hidden');
              return;
            }
          }
          if (commentText) {
            const cRes = await Tasks.addTaskComment(task.id, commentText, session);
            if (!cRes.ok) {
              if (submitBtn) submitBtn.disabled = false;
              errBox.textContent = cRes.error;
              errBox.classList.remove('hidden');
              return;
            }
          }
          if (submitBtn) submitBtn.disabled = false;
          UI.closeModal();
          UI.showToast('Task updated successfully.', 'success');
        };

        if (!isCompletedLocked && Storage.getSettings().confirmStatusChange) {
          UI.confirmDialog({
            title: 'Confirm Task Update',
            message:
              'Save status "' +
              Tasks.getTaskStatusLabel(nextStatus) +
              '" (' +
              nextProgress +
              '%) for ' +
              (task.taskCode || task.id) +
              '?',
            confirmLabel: 'Confirm',
            onConfirm: executeSave
          });
        } else {
          executeSave();
        }
      });
    }
  });
}

/* ---------------- Employee Dashboard Overview ---------------- */
function renderDashboardView(container) {
  if (!dataReady.tasks) {
    container.innerHTML =
      '<div class="panel"><div class="panel-body">' +
      UI.emptyStateHtml('Loading dashboard...', 'Fetching your assigned tasks from Cloud Firestore.') +
      '</div></div>';
    return;
  }

  const counts = API.computeDashboardCounts([], cachedTasks);
  const myTasks = cachedTasks;

  const tasksHtml =
    myTasks.length === 0
      ? UI.emptyStateHtml('No tasks yet.', '')
      : '<div class="table-wrapper"><table class="data-table"><thead><tr>' +
          '<th>Title</th><th>Status</th><th>Start Date</th><th>Due Date</th><th>Action</th>' +
        '</tr></thead><tbody>' +
        myTasks
          .map(function (t) {
            return (
              '<tr>' +
                '<td><button type="button" class="table-link-btn emp-open-task" data-task-id="' + UI.escapeHtml(t.id) + '">' + UI.escapeHtml(t.title) + '</button></td>' +
                '<td>' + UI.renderStatusBadge(t.status) + '</td>' +
                '<td style="color:var(--text-secondary);">' + UI.escapeHtml(UI.formatDate(t.startDate)) + '</td>' +
                '<td style="color:var(--text-secondary);">' + UI.escapeHtml(UI.formatDate(t.dueDate)) + '</td>' +
                '<td><button type="button" class="btn btn-secondary btn-sm emp-quick-update" data-task-id="' + UI.escapeHtml(t.id) + '">Update</button></td>' +
              '</tr>'
            );
          })
          .join('') +
        '</tbody></table></div>';

  container.innerHTML =
    '<div class="page-header">' +
      '<div>' +
        '<h1 class="page-title">Dashboard</h1>' +
        '<p class="page-subtitle">Personal task overview for ' + UI.escapeHtml(session.name) + '</p>' +
      '</div>' +
      '<div class="page-actions">' +
        '<button type="button" class="btn btn-primary" id="emp-dash-my-tasks-btn">My Tasks</button>' +
      '</div>' +
    '</div>' +

    '<div class="kpi-grid kpi-grid-4">' +
      '<div class="kpi-card">' +
        '<div class="kpi-icon-box kpi-tint-orange" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>' +
        '</div>' +
        '<div class="kpi-content"><div class="kpi-value">' + Number(counts.myTotalTasks || 0) + '</div><div class="kpi-label">My Total Tasks</div></div>' +
      '</div>' +
      '<div class="kpi-card">' +
        '<div class="kpi-icon-box kpi-tint-amber" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 22h14"></path><path d="M5 2h14"></path><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"></path><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"></path></svg>' +
        '</div>' +
        '<div class="kpi-content"><div class="kpi-value">' + Number(counts.pendingTasks || 0) + '</div><div class="kpi-label">Pending</div></div>' +
      '</div>' +
      '<div class="kpi-card">' +
        '<div class="kpi-icon-box kpi-tint-violet" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>' +
        '</div>' +
        '<div class="kpi-content"><div class="kpi-value">' + Number(counts.inProgressTasks || 0) + '</div><div class="kpi-label">In Progress</div></div>' +
      '</div>' +
      '<div class="kpi-card">' +
        '<div class="kpi-icon-box kpi-tint-green" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>' +
        '</div>' +
        '<div class="kpi-content"><div class="kpi-value">' + Number(counts.completedTasks || 0) + '</div><div class="kpi-label">Completed</div></div>' +
      '</div>' +
    '</div>' +

    '<div class="panel">' +
      '<div class="panel-header">' +
        '<h2 class="panel-title">Assigned Tasks</h2>' +
      '</div>' +
      '<div class="panel-body no-pad">' + tasksHtml + '</div>' +
    '</div>';

  container.querySelector('#emp-dash-my-tasks-btn').addEventListener('click', function () {
    navigateTo('my-tasks');
  });

  const taskLinks = container.querySelectorAll('.emp-open-task');
  for (let i = 0; i < taskLinks.length; i++) {
    taskLinks[i].addEventListener('click', function (e) {
      navigateTo('task-details', e.currentTarget.getAttribute('data-task-id'));
    });
  }

  const quickBtns = container.querySelectorAll('.emp-quick-update');
  for (let q = 0; q < quickBtns.length; q++) {
    quickBtns[q].addEventListener('click', function (e) {
      const t = findCachedTask(e.currentTarget.getAttribute('data-task-id'));
      if (t) openQuickUpdateModal(t);
    });
  }
}

/* ---------------- My Tasks View ---------------- */
function renderMyTasksFiltered(container) {
  const myTasks = cachedTasks;

  let bodyContent = '';
  if (myTasks.length === 0) {
    bodyContent = UI.emptyStateHtml('No tasks yet.', '');
  } else {
    bodyContent =
      '<div class="table-wrapper"><table class="data-table"><thead><tr>' +
        '<th>Title</th><th>Status</th><th>Start Date</th><th>Due Date</th><th>Actions</th>' +
      '</tr></thead><tbody>' +
      myTasks
        .map(function (t) {
          const completeBtn =
            t.status !== 'Completed'
              ? '<button type="button" class="btn btn-primary btn-sm emp-mark-complete-btn" data-task-id="' + UI.escapeHtml(t.id) + '">Complete</button>'
              : '';
          return (
            '<tr>' +
              '<td>' +
                '<button type="button" class="table-link-btn emp-task-detail-btn" data-task-id="' + UI.escapeHtml(t.id) + '">' + UI.escapeHtml(t.title) + '</button>' +
              '</td>' +
              '<td>' + UI.renderStatusBadge(t.status) + '</td>' +
              '<td style="color:var(--text-secondary);">' + UI.escapeHtml(UI.formatDate(t.startDate)) + '</td>' +
              '<td style="color:var(--text-secondary);">' + UI.escapeHtml(UI.formatDate(t.dueDate)) + '</td>' +
              '<td>' +
                '<div class="table-actions">' +
                  '<button type="button" class="btn btn-secondary btn-sm emp-task-detail-btn" data-task-id="' + UI.escapeHtml(t.id) + '">Details</button>' +
                  '<button type="button" class="btn btn-secondary btn-sm emp-task-update-btn" data-task-id="' + UI.escapeHtml(t.id) + '">Update</button>' +
                  completeBtn +
                '</div>' +
              '</td>' +
            '</tr>'
          );
        })
        .join('') +
      '</tbody></table></div>';
  }

  container.innerHTML =
    '<div class="page-header">' +
      '<div>' +
        '<h1 class="page-title">My Tasks</h1>' +
      '</div>' +
    '</div>' +
    '<div class="panel">' +
      '<div class="panel-body no-pad">' + bodyContent + '</div>' +
    '</div>';

  const detailBtns = container.querySelectorAll('.emp-task-detail-btn');
  for (let d = 0; d < detailBtns.length; d++) {
    detailBtns[d].addEventListener('click', function (e) {
      navigateTo('task-details', e.currentTarget.getAttribute('data-task-id'));
    });
  }

  const updateBtns = container.querySelectorAll('.emp-task-update-btn');
  for (let u = 0; u < updateBtns.length; u++) {
    updateBtns[u].addEventListener('click', function (e) {
      const t = findCachedTask(e.currentTarget.getAttribute('data-task-id'));
      if (t) openQuickUpdateModal(t);
    });
  }

  const completeBtns = container.querySelectorAll('.emp-mark-complete-btn');
  for (let c = 0; c < completeBtns.length; c++) {
    completeBtns[c].addEventListener('click', async function (e) {
      const btn = e.currentTarget;
      const taskId = btn.getAttribute('data-task-id');
      btn.disabled = true;
      const res = await Tasks.updateTaskStatusAndProgress(taskId, 'Completed', 100, session);
      btn.disabled = false;
      if (!res.ok) {
        UI.showToast(res.error, 'error');
        return;
      }
      UI.showToast('Task marked as Completed.', 'success');
    });
  }
}

function renderMyTasksView(container) {
  if (!dataReady.tasks) {
    container.innerHTML =
      '<div class="panel"><div class="panel-body">' +
      UI.emptyStateHtml('Loading tasks...', 'Fetching your assigned tasks from Cloud Firestore.') +
      '</div></div>';
    return;
  }
  renderMyTasksFiltered(container);
}

function refreshLiveView() {
  syncHeaderAndNav();
  const main = document.getElementById('main-view');
  if (!main || !session) return;

  if (currentView === 'dashboard') {
    renderDashboardView(main);
  } else if (currentView === 'my-tasks') {
    renderMyTasksView(main);
  }
}

function renderCurrentView() {
  const main = document.getElementById('main-view');
  if (!main || !session) return;

  if (typeof activeViewCleanup === 'function') {
    const prevCleanup = activeViewCleanup;
    activeViewCleanup = null;
    prevCleanup('spa:view-switch');
  }

  syncHeaderAndNav();

  if (currentView === 'dashboard') {
    renderDashboardView(main);
  } else if (currentView === 'my-tasks') {
    renderMyTasksView(main);
  } else if (currentView === 'meet') {
    activeViewCleanup = Meet.renderMeetView(main, session);
  } else if (currentView === 'task-details') {
    activeViewCleanup = Tasks.renderTaskDetailsView(main, currentTaskId, session, {
      onBack: function () {
        navigateTo('my-tasks');
      }
    });
  } else if (currentView === 'profile') {
    activeViewCleanup = Tasks.renderProfileView(main, session, {
      onProfileUpdated: function (updatedSession) {
        session = updatedSession;
        syncHeaderAndNav();
      },
      onSessionSynced: function (syncedSession) {
        session = syncedSession;
        syncHeaderAndNav();
      }
    });
  } else if (currentView === 'settings') {
    Tasks.renderSettingsView(main, session);
  }
}

let isCleaningUpStreams = false;

function cleanupStreams(triggerEvent = 'app:cleanup') {
  const safeTrigger = typeof triggerEvent === 'string' ? triggerEvent : 'app:cleanup';
  if (isCleaningUpStreams) return;
  if (typeof activeViewCleanup !== 'function' && streamUnsubscribers.length === 0) return;

  isCleaningUpStreams = true;
  try {
    if (typeof activeViewCleanup === 'function') {
      const cleanupFn = activeViewCleanup;
      activeViewCleanup = null;
      cleanupFn(safeTrigger);
    }
    while (streamUnsubscribers.length) {
      const unsub = streamUnsubscribers.pop();
      if (typeof unsub === 'function') unsub();
    }
  } finally {
    isCleaningUpStreams = false;
  }
}

async function initEmployeeApp() {
  session = await Auth.requireAuth('employee');
  if (!session) return;

  UI.applySettingsToBody();
  closeMobileDrawer = UI.setupSidebarToggle();
  parseHash();

  const navItems = document.querySelectorAll('.nav-item[data-view]');
  for (let i = 0; i < navItems.length; i++) {
    navItems[i].addEventListener('click', function (e) {
      const targetView = e.currentTarget.getAttribute('data-view');
      navigateTo(targetView);
    });
  }

  const topbarNotifBtn = document.getElementById('topbar-notif-btn');
  if (topbarNotifBtn) {
    topbarNotifBtn.addEventListener('click', function () {
      UI.openNotificationsModal(cachedNotifications, {
        onMarkRead: function (id) {
          return API.markNotificationRead(id);
        },
        onMarkAllRead: function (list) {
          return API.markAllNotificationsRead(list);
        },
        onOpenMeet: function () {
          navigateTo('meet');
        }
      });
    });
  }

  const topbarProfileBtn = document.getElementById('topbar-profile-btn');
  if (topbarProfileBtn) {
    topbarProfileBtn.addEventListener('click', function () {
      navigateTo('profile');
    });
  }

  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', function () {
      cleanupStreams('button:logout');
      Auth.logout();
    });
  }

  window.addEventListener('hashchange', function () {
    parseHash();
    renderCurrentView();
  });
  window.addEventListener('beforeunload', function () {
    cleanupStreams('window:beforeunload');
  });
  window.addEventListener('pagehide', function () {
    cleanupStreams('window:pagehide');
  });

  API.syncDirectoryMember(session);

  streamUnsubscribers.push(
    API.subscribeCurrentUser(session.uid, function (updatedUser) {
      if (UI.isManagerRole(updatedUser.role)) {
        cleanupStreams('role:promoted');
        window.location.replace('admin.html');
        return;
      }
      session = updatedUser;
      syncHeaderAndNav();
      const main = document.getElementById('main-view');
      if (currentView === 'profile' && main && typeof main.__syncProfileSession === 'function') {
        main.__syncProfileSession(updatedUser);
      }
    })
  );
  streamUnsubscribers.push(
    API.subscribeTasks(session, function (tasks) {
      cachedTasks = tasks;
      dataReady.tasks = true;
      refreshLiveView();
    })
  );
  let knownNotifIds = null;
  streamUnsubscribers.push(
    API.subscribeNotifications(
      session.uid,
      function (notifications) {
        cachedNotifications = notifications || [];
        UI.syncTopbarNotificationBadge(cachedNotifications);
        if (knownNotifIds !== null) {
          cachedNotifications.forEach(function (n) {
            if (n && !n.read && !knownNotifIds.has(n.id)) {
              UI.showToast(n.title ? `${n.title}: ${n.message}` : n.message, 'info');
            }
          });
        }
        knownNotifIds = new Set(cachedNotifications.map((n) => n.id));
      },
      function (err) {
        console.warn('[TaskFlow] Notifications listener warning:', err);
      }
    )
  );
  streamUnsubscribers.push(API.startMeetingPresenceMonitor(session));

  renderCurrentView();
}

document.addEventListener('DOMContentLoaded', function () {
  if (document.body.getAttribute('data-page') === 'employee') {
    initEmployeeApp();
  }
});
