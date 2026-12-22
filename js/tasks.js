/**
 * Shared Task Details, Status/Progress Updates, Comments, History,
 * Profile, and Settings views (Cloud Firestore + Firebase Auth backed).
 */
import { Storage } from './storage.js';
import { UI } from './common.js';
import { API } from './api.js';
import { Auth } from './auth.js';

export const TASK_STATUSES = ['To Do', 'In Progress', 'Completed'];
export const TASK_PRIORITIES = ['Low', 'Medium', 'High'];

export function getTaskStatusLabel(status) {
  return UI.getTaskStatusLabel(status);
}

function normalizeTaskStatusValue(status) {
  if (status === 'In Progress' || status === 'Review') return 'In Progress';
  if (status === 'Completed') return 'Completed';
  return 'To Do';
}

export async function updateTaskStatusAndProgress(taskId, newStatus, newProgress, session) {
  if (TASK_STATUSES.indexOf(newStatus) === -1) {
    return { ok: false, error: 'Invalid task status selected.' };
  }

  let pct = parseInt(newProgress, 10);
  if (isNaN(pct) || pct < 0 || pct > 100) {
    return { ok: false, error: 'Progress percentage must be between 0 and 100.' };
  }

  if (newStatus === 'Completed') {
    pct = 100;
  }

  try {
    await API.updateTaskProgress(taskId, { status: newStatus, progress: pct }, session);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || 'Failed to update task progress.' };
  }
}

export async function addTaskComment(taskId, rawMessage, session) {
  const message = String(rawMessage || '').trim();
  if (!message) {
    return { ok: false, error: 'Please enter a comment before submitting.' };
  }

  try {
    await API.addTaskComment(taskId, message, session);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || 'Failed to post comment.' };
  }
}

function buildCommentsHtml(comments) {
  if (!comments || comments.length === 0) {
    return '<p style="color: var(--text-muted); font-size: 0.875rem; margin-bottom: 16px;">No comments added yet.</p>';
  }
  return (
    '<div class="comment-list">' +
    comments
      .map(function (c) {
        const roleLabel = UI.isAdminRole(c.authorRole)
          ? 'Administrator'
          : UI.formatRoleLabel(c.authorRole || 'employee');
        return (
          '<div class="comment-item">' +
            '<div class="comment-header">' +
              '<div>' +
                '<span class="comment-author">' + UI.escapeHtml(c.authorName) + '</span>' +
                '<span class="comment-role">' + UI.escapeHtml(roleLabel) + '</span>' +
              '</div>' +
              '<span class="comment-time">' + UI.escapeHtml(UI.formatDateTime(c.createdAt)) + '</span>' +
            '</div>' +
            '<div class="comment-text">' + UI.escapeHtml(c.message) + '</div>' +
          '</div>'
        );
      })
      .join('') +
    '</div>'
  );
}

function buildHistoryHtml(history) {
  if (!history || history.length === 0) {
    return '<div class="panel-body"><p style="color: var(--text-muted); font-size: 0.875rem;">No activity history recorded yet.</p></div>';
  }
  return (
    '<ul class="activity-list">' +
    history
      .map(function (h) {
        return (
          '<li class="activity-item">' +
            '<div class="activity-text">' + UI.escapeHtml(h.action) + '</div>' +
            '<div class="activity-meta">' +
              '<span>' + UI.escapeHtml(h.actorName) + '</span>' +
              '<span aria-hidden="true">&middot;</span>' +
              '<span class="mono">' + UI.escapeHtml(UI.formatDateTime(h.createdAt)) + '</span>' +
            '</div>' +
          '</li>'
        );
      })
      .join('') +
    '</ul>'
  );
}

function buildTaskMetaHtml(task) {
  const assigneeDisplay = task.assignedTo
    ? task.assignedToName + (task.assignedEmployeeCode ? ' (' + task.assignedEmployeeCode + ')' : '')
    : 'Unassigned';

  return (
    '<div style="margin-bottom: 16px;">' +
      '<div style="font-size:0.75rem; color:var(--text-secondary); margin-bottom:6px; font-weight:600;">Overall Progress</div>' +
      UI.renderProgressBar(task.progress, task.status) +
    '</div>' +
    '<div class="meta-list">' +
      '<div class="meta-row"><span class="meta-key">Task ID</span><span class="meta-val mono">' + UI.escapeHtml(task.taskCode || task.id) + '</span></div>' +
      '<div class="meta-row"><span class="meta-key">Assigned To</span><span class="meta-val">' + UI.escapeHtml(assigneeDisplay) + '</span></div>' +
      '<div class="meta-row"><span class="meta-key">Priority</span><span class="meta-val">' + UI.renderPriorityBadge(task.priority) + '</span></div>' +
      '<div class="meta-row"><span class="meta-key">Start Date</span><span class="meta-val mono">' + UI.escapeHtml(UI.formatDate(task.startDate)) + '</span></div>' +
      '<div class="meta-row"><span class="meta-key">Due Date</span><span class="meta-val mono">' + UI.escapeHtml(UI.formatDate(task.dueDate)) + '</span></div>' +
      '<div class="meta-row"><span class="meta-key">Created Date</span><span class="meta-val mono">' + UI.escapeHtml(UI.formatDateTime(task.createdAt)) + '</span></div>' +
      '<div class="meta-row"><span class="meta-key">Last Updated</span><span class="meta-val mono">' + UI.escapeHtml(UI.formatDateTime(task.updatedAt)) + '</span></div>' +
    '</div>'
  );
}

/* ---------------- Shared Real-Time Task Details View ---------------- */
export function renderTaskDetailsView(container, taskId, session, callbacks) {
  if (!taskId) {
    container.innerHTML =
      '<div class="panel"><div class="panel-body">' +
      UI.emptyStateHtml(
        'Task not found',
        'No task was specified.',
        '<button type="button" class="btn btn-secondary" id="details-back-btn">Go Back</button>'
      ) +
      '</div></div>';
    const bBtn = container.querySelector('#details-back-btn');
    if (bBtn && callbacks && callbacks.onBack) bBtn.addEventListener('click', callbacks.onBack);
    return function () {};
  }

  container.innerHTML =
    '<div class="panel"><div class="panel-body">' +
    UI.emptyStateHtml('Loading task details...', 'Connecting to live Cloud Firestore task stream.') +
    '</div></div>';

  let mountedTaskId = null;
  let latestTask = null;

  const unsubscribe = API.subscribeTaskDetails(
    taskId,
    function (data) {
      const task = data.task;
      const history = data.activities || [];
      const comments = data.comments || [];

      if (!task) {
        mountedTaskId = null;
        latestTask = null;
        container.innerHTML =
          '<div class="panel"><div class="panel-body">' +
          UI.emptyStateHtml(
            'Task not found',
            'The requested task may have been deleted or reassigned.',
            '<button type="button" class="btn btn-secondary" id="details-back-btn">Go Back</button>'
          ) +
          '</div></div>';
        const backErrBtn = container.querySelector('#details-back-btn');
        if (backErrBtn && callbacks && callbacks.onBack) {
          backErrBtn.addEventListener('click', callbacks.onBack);
        }
        return;
      }

      latestTask = task;
      const isEmployeeCompletedLocked = !UI.isManagerRole(session.role) && task.status === 'Completed';

      // Incremental live DOM update if already mounted (preserves in-progress comment/progress edits)
      if (mountedTaskId === task.id) {
        const badgeRow = container.querySelector('#detail-badges-row');
        if (badgeRow) {
          badgeRow.innerHTML =
            '<span class="mono" style="font-size:0.8125rem; color:var(--text-secondary); font-weight:600;">' +
              UI.escapeHtml(task.taskCode || task.id) +
            '</span>' +
            UI.renderStatusBadge(task.status) +
            UI.renderPriorityBadge(task.priority);
        }
        const titleEl = container.querySelector('#detail-task-title');
        if (titleEl) titleEl.textContent = task.title;

        const descEl = container.querySelector('#detail-task-description');
        if (descEl) descEl.textContent = task.description || 'No description provided.';

        const commentsHeading = container.querySelector('#detail-comments-heading');
        if (commentsHeading) commentsHeading.textContent = 'Task Comments (' + comments.length + ')';

        const commentsWrap = container.querySelector('#detail-comments-container');
        if (commentsWrap) commentsWrap.innerHTML = buildCommentsHtml(comments);

        const metaWrap = container.querySelector('#detail-meta-container');
        if (metaWrap) metaWrap.innerHTML = buildTaskMetaHtml(task);

        const historyWrap = container.querySelector('#detail-history-container');
        if (historyWrap) historyWrap.innerHTML = buildHistoryHtml(history);

        const statusSelect = container.querySelector('#detail-status-select');
        const rangeInput = container.querySelector('#detail-progress-range');
        const numberInput = container.querySelector('#detail-progress-number');
        const progressSubmit = container.querySelector('#detail-progress-submit');
        const lockNote = container.querySelector('#detail-completed-lock-note');
        const markCompleteBtn = container.querySelector('#detail-mark-complete-btn');

        if (statusSelect && document.activeElement !== statusSelect) {
          statusSelect.value = normalizeTaskStatusValue(task.status);
          statusSelect.disabled = isEmployeeCompletedLocked;
        }
        if (rangeInput && numberInput && document.activeElement !== rangeInput && document.activeElement !== numberInput) {
          rangeInput.value = String(Number(task.progress || 0));
          numberInput.value = String(Number(task.progress || 0));
          rangeInput.disabled = isEmployeeCompletedLocked;
          numberInput.disabled = isEmployeeCompletedLocked;
        }
        if (progressSubmit) progressSubmit.disabled = isEmployeeCompletedLocked;
        if (lockNote) lockNote.classList.toggle('hidden', !isEmployeeCompletedLocked);
        if (markCompleteBtn) markCompleteBtn.classList.toggle('hidden', task.status === 'Completed');
        return;
      }

      mountedTaskId = task.id;

      const adminActionsHtml =
        UI.isManagerRole(session.role)
          ? '<button type="button" class="btn btn-secondary" id="detail-edit-task-btn">Edit Task</button>' +
            '<button type="button" class="btn btn-danger-outline" id="detail-delete-task-btn">Delete Task</button>'
          : '<button type="button" class="btn btn-primary' +
            (task.status === 'Completed' ? ' hidden' : '') +
            '" id="detail-mark-complete-btn">Mark Completed</button>';

      const normalizedStatus = normalizeTaskStatusValue(task.status);
      const statusOptionsHtml = TASK_STATUSES.map(function (st) {
        return (
          '<option value="' +
          UI.escapeHtml(st) +
          '"' +
          (normalizedStatus === st ? ' selected' : '') +
          '>' +
          UI.escapeHtml(getTaskStatusLabel(st)) +
          '</option>'
        );
      }).join('');

      container.innerHTML =
        '<div class="page-header">' +
          '<div>' +
            '<div style="display:flex; align-items:center; gap:10px; margin-bottom:8px; flex-wrap:wrap;">' +
              '<button type="button" class="btn btn-secondary btn-sm" id="details-back-btn">&larr; Back</button>' +
              '<div id="detail-badges-row" style="display:inline-flex; align-items:center; gap:10px; flex-wrap:wrap;">' +
                '<span class="mono" style="font-size:0.8125rem; color:var(--text-secondary); font-weight:600;">' +
                  UI.escapeHtml(task.taskCode || task.id) +
                '</span>' +
                UI.renderStatusBadge(task.status) +
                UI.renderPriorityBadge(task.priority) +
              '</div>' +
            '</div>' +
            '<h1 id="detail-task-title" class="page-title">' + UI.escapeHtml(task.title) + '</h1>' +
          '</div>' +
          '<div class="page-actions">' + adminActionsHtml + '</div>' +
        '</div>' +

        '<div class="details-grid">' +
          '<div>' +
            '<div class="panel">' +
              '<div class="panel-header"><h2 class="panel-title">Description</h2></div>' +
              '<div class="panel-body">' +
                '<p id="detail-task-description" class="task-description-prose">' +
                  UI.escapeHtml(task.description || 'No description provided.') +
                '</p>' +
              '</div>' +
            '</div>' +

            '<div class="panel">' +
              '<div class="panel-header"><h2 class="panel-title">Update Progress &amp; Status</h2></div>' +
              '<div class="panel-body">' +
                '<div id="detail-completed-lock-note" class="form-info-box' +
                  (isEmployeeCompletedLocked ? '' : ' hidden') +
                '">This task is marked Completed. Contact an administrator if it needs to be reopened.</div>' +
                '<form id="task-progress-form">' +
                  '<div class="form-grid">' +
                    '<div class="form-group">' +
                      '<label class="form-label" for="detail-status-select">Status</label>' +
                      '<select id="detail-status-select" class="form-control"' +
                        (isEmployeeCompletedLocked ? ' disabled' : '') +
                      '>' + statusOptionsHtml + '</select>' +
                    '</div>' +
                    '<div class="form-group">' +
                      '<label class="form-label" for="detail-progress-number">Completion Percentage</label>' +
                      '<div class="range-pair">' +
                        '<input type="range" id="detail-progress-range" min="0" max="100" value="' +
                          Number(task.progress || 0) +
                        '" aria-label="Completion percentage slider"' +
                          (isEmployeeCompletedLocked ? ' disabled' : '') +
                        '>' +
                        '<input type="number" id="detail-progress-number" class="form-control mono" min="0" max="100" value="' +
                          Number(task.progress || 0) +
                        '"' + (isEmployeeCompletedLocked ? ' disabled' : '') + '>' +
                      '</div>' +
                    '</div>' +
                  '</div>' +
                  '<div style="margin-top: 16px; display:flex; justify-content:flex-end;">' +
                    '<button type="submit" id="detail-progress-submit" class="btn btn-primary"' +
                      (isEmployeeCompletedLocked ? ' disabled' : '') +
                    '>Save Progress Update</button>' +
                  '</div>' +
                '</form>' +
              '</div>' +
            '</div>' +

            '<div class="panel">' +
              '<div class="panel-header"><h2 id="detail-comments-heading" class="panel-title">Task Comments (' + comments.length + ')</h2></div>' +
              '<div class="panel-body">' +
                '<div id="detail-comments-container">' + buildCommentsHtml(comments) + '</div>' +
                '<form id="task-comment-form">' +
                  '<div class="form-group">' +
                    '<label class="form-label" for="detail-comment-input">Add Progress Comment</label>' +
                    '<textarea id="detail-comment-input" class="form-control" placeholder="Write a status note, blocker detail, or update..." required></textarea>' +
                  '</div>' +
                  '<div style="display:flex; justify-content:flex-end;">' +
                    '<button type="submit" class="btn btn-secondary">Post Comment</button>' +
                  '</div>' +
                '</form>' +
              '</div>' +
            '</div>' +
          '</div>' +

          '<div>' +
            '<div class="panel">' +
              '<div class="panel-header"><h2 class="panel-title">Task Metadata</h2></div>' +
              '<div id="detail-meta-container" class="panel-body">' + buildTaskMetaHtml(task) + '</div>' +
            '</div>' +

            '<div class="panel">' +
              '<div class="panel-header"><h2 class="panel-title">Task Activity History</h2></div>' +
              '<div id="detail-history-container" class="panel-body no-pad">' + buildHistoryHtml(history) + '</div>' +
            '</div>' +
          '</div>' +
        '</div>';

      const backBtn = container.querySelector('#details-back-btn');
      if (backBtn && callbacks && callbacks.onBack) {
        backBtn.addEventListener('click', callbacks.onBack);
      }

      const statusSelect = container.querySelector('#detail-status-select');
      const rangeInput = container.querySelector('#detail-progress-range');
      const numberInput = container.querySelector('#detail-progress-number');

      if (rangeInput && numberInput) {
        rangeInput.addEventListener('input', function () {
          numberInput.value = rangeInput.value;
        });
        numberInput.addEventListener('input', function () {
          const v = Math.max(0, Math.min(100, parseInt(numberInput.value || '0', 10)));
          rangeInput.value = isNaN(v) ? '0' : String(v);
        });
      }

      if (statusSelect && rangeInput && numberInput) {
        statusSelect.addEventListener('change', function () {
          if (statusSelect.value === 'Completed') {
            rangeInput.value = '100';
            numberInput.value = '100';
          }
        });
      }

      const progressForm = container.querySelector('#task-progress-form');
      if (progressForm) {
        progressForm.addEventListener('submit', function (e) {
          e.preventDefault();
          const nextStatus = statusSelect.value;
          const nextPct = numberInput.value;

          const executeSave = async function () {
            const btn = progressForm.querySelector('button[type="submit"]');
            if (btn) btn.disabled = true;
            const res = await updateTaskStatusAndProgress(latestTask.id, nextStatus, nextPct, session);
            if (btn) btn.disabled = !UI.isManagerRole(session.role) && nextStatus === 'Completed' && res.ok;
            if (!res.ok) {
              UI.showToast(res.error, 'error');
              return;
            }
            UI.showToast('Task progress updated.', 'success');
          };

          if (Storage.getSettings().confirmStatusChange) {
            UI.confirmDialog({
              title: 'Confirm Status Update',
              message:
                'Update task ' +
                (latestTask.taskCode || latestTask.id) +
                ' to "' +
                nextStatus +
                '" (' +
                nextPct +
                '%)?',
              confirmLabel: 'Update',
              onConfirm: executeSave
            });
          } else {
            executeSave();
          }
        });
      }

      const markCompleteBtn = container.querySelector('#detail-mark-complete-btn');
      if (markCompleteBtn) {
        markCompleteBtn.addEventListener('click', async function () {
          markCompleteBtn.disabled = true;
          const res = await updateTaskStatusAndProgress(latestTask.id, 'Completed', 100, session);
          markCompleteBtn.disabled = false;
          if (!res.ok) {
            UI.showToast(res.error, 'error');
            return;
          }
          UI.showToast('Task marked as Completed.', 'success');
        });
      }

      const commentForm = container.querySelector('#task-comment-form');
      if (commentForm) {
        commentForm.addEventListener('submit', async function (e) {
          e.preventDefault();
          const input = container.querySelector('#detail-comment-input');
          const btn = commentForm.querySelector('button[type="submit"]');
          if (btn) btn.disabled = true;
          const res = await addTaskComment(latestTask.id, input.value, session);
          if (btn) btn.disabled = false;
          if (!res.ok) {
            UI.showToast(res.error, 'error');
            return;
          }
          input.value = '';
          UI.showToast('Comment posted.', 'success');
        });
      }

      if (UI.isManagerRole(session.role)) {
        const editBtn = container.querySelector('#detail-edit-task-btn');
        if (editBtn && callbacks && callbacks.onEditTask) {
          editBtn.addEventListener('click', function () {
            if (latestTask) callbacks.onEditTask(latestTask);
          });
        }
        const deleteBtn = container.querySelector('#detail-delete-task-btn');
        if (deleteBtn && callbacks && callbacks.onDeleteTask) {
          deleteBtn.addEventListener('click', function () {
            if (latestTask) callbacks.onDeleteTask(latestTask);
          });
        }
      }
    },
    function (err) {
      container.innerHTML =
        '<div class="panel"><div class="panel-body">' +
        UI.emptyStateHtml(
          'Access restricted',
          (err && err.message) || 'You do not have permission to view this task.',
          '<button type="button" class="btn btn-secondary" id="details-back-btn">Go Back</button>'
        ) +
        '</div></div>';
      const backErrBtn = container.querySelector('#details-back-btn');
      if (backErrBtn && callbacks && callbacks.onBack) {
        backErrBtn.addEventListener('click', callbacks.onBack);
      }
    },
    session
  );

  return unsubscribe;
}

/* ---------------- Reauthentication Helper for Password Change ---------------- */
function openReauthModal(nameVal, newPassVal, onSuccess) {
  UI.openModal({
    title: 'Confirm Current Password',
    size: 'sm',
    bodyHtml:
      '<form id="reauth-form">' +
        '<p style="color:var(--text-secondary); font-size:0.875rem; margin-bottom:12px;">' +
          'For security, enter your current password to confirm changing your password.' +
        '</p>' +
        '<div id="reauth-error" class="form-error-box hidden"></div>' +
        '<div class="form-group">' +
          '<label class="form-label" for="reauth-current-password">Current Password<span class="required-mark">*</span></label>' +
          '<input type="password" id="reauth-current-password" class="form-control" required />' +
        '</div>' +
      '</form>',
    footerHtml:
      '<button type="button" class="btn btn-secondary" id="reauth-cancel-btn">Cancel</button>' +
      '<button type="submit" form="reauth-form" class="btn btn-primary">Confirm &amp; Save</button>',
    onMount: function (overlay) {
      overlay.querySelector('#reauth-cancel-btn').addEventListener('click', UI.closeModal);
      const errBox = overlay.querySelector('#reauth-error');
      const submitBtn = overlay.querySelector('button[type="submit"]');
      overlay.querySelector('#reauth-form').addEventListener('submit', async function (e) {
        e.preventDefault();
        errBox.classList.add('hidden');
        const currentPassword = overlay.querySelector('#reauth-current-password').value;
        if (!currentPassword) {
          errBox.textContent = 'Please enter your current password.';
          errBox.classList.remove('hidden');
          return;
        }
        if (submitBtn) submitBtn.disabled = true;
        const res = await Auth.updateCurrentProfile({
          name: nameVal,
          newPassword: newPassVal,
          currentPassword
        });
        if (submitBtn) submitBtn.disabled = false;
        if (!res.ok) {
          errBox.textContent = res.error;
          errBox.classList.remove('hidden');
          return;
        }
        UI.closeModal();
        onSuccess(res.session);
      });
    }
  });
}

/* ---------------- Shared Profile Page ---------------- */
export function renderProfileView(container, session, callbacks) {
  let currentProfile = session;
  let isDisposed = false;

  const roleText = UI.formatRoleLabel(currentProfile.role);
  container.innerHTML =
    '<div class="page-header">' +
      '<div>' +
        '<h1 class="page-title">Profile</h1>' +
        '<p class="page-subtitle">Your account details</p>' +
      '</div>' +
      '<div class="page-actions">' +
        '<button type="button" class="btn btn-secondary" id="profile-open-settings-btn">Workspace Settings</button>' +
      '</div>' +
    '</div>' +
    '<div class="profile-layout">' +
      '<div class="panel">' +
        '<div class="panel-body">' +
          '<div class="profile-hero">' +
            '<div class="profile-hero-avatar-wrap">' +
              '<span id="profile-hero-avatar" class="user-avatar-circle avatar-lg" aria-hidden="true"></span>' +
            '</div>' +
            '<div class="profile-hero-info">' +
              '<div class="profile-hero-name" id="profile-hero-name">' + UI.escapeHtml(currentProfile.name) + '</div>' +
              '<div class="profile-hero-role" id="profile-hero-role">' + UI.escapeHtml(currentProfile.designation || roleText) + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="profile-details-grid">' +
            '<div>' +
              '<div class="profile-field-label">Email</div>' +
              '<div class="profile-field-value" id="profile-detail-email">' + UI.escapeHtml(currentProfile.email) + '</div>' +
            '</div>' +
            '<div>' +
              '<div class="profile-field-label">Role</div>' +
              '<div class="profile-field-value" id="profile-detail-role">' + UI.escapeHtml(roleText) + '</div>' +
            '</div>' +
            '<div>' +
              '<div class="profile-field-label">Designation</div>' +
              '<div class="profile-field-value" id="profile-detail-designation">' + UI.escapeHtml(currentProfile.designation || roleText) + '</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">Update Account &amp; Password</h2></div>' +
        '<div class="panel-body">' +
          '<form id="profile-update-form">' +
            '<div id="profile-form-error" class="form-error-box hidden"></div>' +
            '<div id="profile-form-success" class="form-info-box hidden"></div>' +
            '<div class="form-group">' +
              '<label class="form-label" for="profile-name">Full Name<span class="required-mark">*</span></label>' +
              '<input type="text" id="profile-name" class="form-control" value="' + UI.escapeHtml(currentProfile.name) + '" required>' +
            '</div>' +
            '<div class="form-group">' +
              '<div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">' +
                '<label class="form-label" for="profile-current-password">Current Password</label>' +
                '<button type="button" id="profile-forgot-password-btn" class="table-link-btn" style="font-size:0.8125rem; font-weight:500;">Forgot password?</button>' +
              '</div>' +
              '<input type="password" id="profile-current-password" class="form-control" autocomplete="current-password" placeholder="Required when setting a new password">' +
            '</div>' +
            '<div class="form-group">' +
              '<label class="form-label" for="profile-password">New Password (Optional)</label>' +
              '<div class="password-input-wrap">' +
                '<input type="password" id="profile-password" class="form-control" autocomplete="new-password" placeholder="Leave blank to keep current password">' +
                '<button type="button" id="profile-toggle-password-btn" class="password-toggle-btn" aria-label="Show new password">' +
                  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                    '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>' +
                    '<circle cx="12" cy="12" r="3"></circle>' +
                  '</svg>' +
                '</button>' +
              '</div>' +
              '<span class="form-hint">Minimum 6 characters if updating.</span>' +
            '</div>' +
            '<div class="form-group">' +
              '<label class="form-label" for="profile-confirm-password">Confirm New Password</label>' +
              '<input type="password" id="profile-confirm-password" class="form-control" autocomplete="new-password" placeholder="Re-enter new password">' +
            '</div>' +
            '<div style="display:flex; justify-content:flex-end;">' +
              '<button type="submit" class="btn btn-primary">Save Changes</button>' +
            '</div>' +
          '</form>' +
        '</div>' +
      '</div>' +
    '</div>';

  const heroAvatarEl = container.querySelector('#profile-hero-avatar');
  const heroNameEl = container.querySelector('#profile-hero-name');
  const heroRoleEl = container.querySelector('#profile-hero-role');
  const detailEmailEl = container.querySelector('#profile-detail-email');
  const detailRoleEl = container.querySelector('#profile-detail-role');
  const detailDesignationEl = container.querySelector('#profile-detail-designation');

  function syncProfileUI(user) {
    if (!user || isDisposed) return;
    currentProfile = user;
    const nextRoleText = UI.formatRoleLabel(user.role);

    UI.applyAvatarToElement(heroAvatarEl, user);
    if (heroNameEl) heroNameEl.textContent = user.name || '';
    if (heroRoleEl) heroRoleEl.textContent = user.designation || nextRoleText;
    if (detailEmailEl) detailEmailEl.textContent = user.email || '';
    if (detailRoleEl) detailRoleEl.textContent = nextRoleText;
    if (detailDesignationEl) detailDesignationEl.textContent = user.designation || nextRoleText;
  }

  syncProfileUI(currentProfile);

  container.__syncProfileSession = function (nextUser) {
    if (!isDisposed) {
      syncProfileUI(nextUser);
    }
  };

  API.refreshUserProfile(currentProfile.uid)
    .then(function (res) {
      if (isDisposed || !res || !res.user) return;
      syncProfileUI(res.user);
      if (callbacks && typeof callbacks.onSessionSynced === 'function') {
        callbacks.onSessionSynced(res.user);
      }
    })
    .catch(function () {
      // Keep current session visible if offline or transient error occurs
    });

  const openSettingsBtn = container.querySelector('#profile-open-settings-btn');
  if (openSettingsBtn) {
    openSettingsBtn.addEventListener('click', function () {
      window.location.hash = '#settings';
    });
  }

  const form = container.querySelector('#profile-update-form');
  const errorBox = container.querySelector('#profile-form-error');
  const successBox = container.querySelector('#profile-form-success');
  const newPassInput = container.querySelector('#profile-password');
  const confirmPassInput = container.querySelector('#profile-confirm-password');
  const currentPassInput = container.querySelector('#profile-current-password');
  const toggleNewPassBtn = container.querySelector('#profile-toggle-password-btn');
  const forgotPassBtn = container.querySelector('#profile-forgot-password-btn');

  if (toggleNewPassBtn && newPassInput) {
    toggleNewPassBtn.addEventListener('click', function () {
      const isHidden = newPassInput.type === 'password';
      newPassInput.type = isHidden ? 'text' : 'password';
      if (confirmPassInput) confirmPassInput.type = isHidden ? 'text' : 'password';
      toggleNewPassBtn.setAttribute('aria-label', isHidden ? 'Hide new password' : 'Show new password');
    });
  }

  if (forgotPassBtn) {
    forgotPassBtn.addEventListener('click', async function () {
      errorBox.classList.add('hidden');
      successBox.classList.add('hidden');
      forgotPassBtn.disabled = true;
      try {
        await API.sendPasswordReset(session.email);
        successBox.textContent =
          'Password reset link sent to ' + session.email + '. Check your inbox (and spam folder) to set a new password.';
        successBox.classList.remove('hidden');
        UI.showToast('Password reset email sent to ' + session.email + '.', 'success');
      } catch (err) {
        errorBox.textContent = err.message || 'Could not send password reset email.';
        errorBox.classList.remove('hidden');
      } finally {
        forgotPassBtn.disabled = false;
      }
    });
  }

  if (form) {
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      errorBox.classList.add('hidden');
      successBox.classList.add('hidden');

      const nameVal = container.querySelector('#profile-name').value;
      const currentPassVal = currentPassInput ? currentPassInput.value : '';
      const passVal = newPassInput ? newPassInput.value : '';
      const confirmPassVal = confirmPassInput ? confirmPassInput.value : '';

      if (passVal) {
        if (passVal.length < 6) {
          errorBox.textContent = 'New password must be at least 6 characters long.';
          errorBox.classList.remove('hidden');
          return;
        }
        if (passVal !== confirmPassVal) {
          errorBox.textContent = 'New password and confirmation do not match.';
          errorBox.classList.remove('hidden');
          return;
        }
      }

      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;

      const res = await Auth.updateCurrentProfile({
        name: nameVal,
        newPassword: passVal,
        currentPassword: currentPassVal
      });
      if (submitBtn) submitBtn.disabled = false;

      if (!res.ok) {
        if (res.code === 'auth/requires-recent-login' && passVal) {
          openReauthModal(nameVal, passVal, function (updatedSession) {
            syncProfileUI(updatedSession);
            if (currentPassInput) currentPassInput.value = '';
            if (newPassInput) newPassInput.value = '';
            if (confirmPassInput) confirmPassInput.value = '';
            successBox.textContent = 'Profile and password updated successfully.';
            successBox.classList.remove('hidden');
            UI.showToast('Profile and password updated successfully.', 'success');
            if (callbacks && typeof callbacks.onProfileUpdated === 'function') {
              callbacks.onProfileUpdated(updatedSession);
            }
          });
          return;
        }
        errorBox.textContent = UI.formatActionErrorMessage(res.error ? { message: res.error } : null, 'Could not update profile.');
        errorBox.classList.remove('hidden');
        return;
      }
      syncProfileUI(res.session);
      if (currentPassInput) currentPassInput.value = '';
      if (newPassInput) newPassInput.value = '';
      if (confirmPassInput) confirmPassInput.value = '';
      successBox.textContent = passVal ? 'Profile and password updated successfully.' : 'Profile updated successfully.';
      successBox.classList.remove('hidden');
      UI.showToast(passVal ? 'Profile and password updated successfully.' : 'Profile updated successfully.', 'success');
      if (callbacks && typeof callbacks.onProfileUpdated === 'function') {
        callbacks.onProfileUpdated(res.session);
      }
    });
  }

  return function cleanupProfileView() {
    isDisposed = true;
    if (container.__syncProfileSession) {
      delete container.__syncProfileSession;
    }
  };
}

/* ---------------- Shared Settings Page ---------------- */
export function renderSettingsView(container, session) {
  const settings = Storage.getSettings();

  const dataManagementHtml =
    UI.isAdminRole(session.role)
      ? '<div class="panel">' +
          '<div class="panel-header"><h2 class="panel-title">Workspace Data Management</h2></div>' +
          '<div class="panel-body">' +
            '<div class="setting-row">' +
              '<div class="setting-info">' +
                '<h4>Export Workspace Data</h4>' +
                '<p>Download a JSON backup of employees, tasks, and activity history from Cloud Firestore.</p>' +
              '</div>' +
              '<button type="button" class="btn btn-secondary" id="settings-export-btn">Export JSON</button>' +
            '</div>' +
          '</div>' +
        '</div>'
      : '';

  container.innerHTML =
    '<div class="page-header">' +
      '<div>' +
        '<h1 class="page-title">Settings</h1>' +
        '<p class="page-subtitle">Configure display preferences and workspace options.</p>' +
      '</div>' +
    '</div>' +
    '<div class="settings-grid">' +
      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">Interface Preferences</h2></div>' +
        '<div class="panel-body">' +
          '<div class="setting-row">' +
            '<div class="setting-info">' +
              '<h4>Compact Table Density</h4>' +
              '<p>Reduce vertical row padding to show more records per screen.</p>' +
            '</div>' +
            '<input type="checkbox" class="switch-input" id="setting-compact-tables" ' +
              (settings.compactTables ? 'checked' : '') +
              ' aria-label="Compact table density">' +
          '</div>' +
          '<div class="setting-row">' +
            '<div class="setting-info">' +
              '<h4>Confirm Status Updates</h4>' +
              '<p>Ask for confirmation before saving task status or progress changes.</p>' +
            '</div>' +
            '<input type="checkbox" class="switch-input" id="setting-confirm-status" ' +
              (settings.confirmStatusChange ? 'checked' : '') +
              ' aria-label="Confirm status updates">' +
          '</div>' +
          '<div class="setting-row">' +
            '<div class="setting-info">' +
              '<h4>Date Format</h4>' +
              '<p>Choose how dates appear across tables and task metadata.</p>' +
            '</div>' +
            '<select id="setting-date-format" class="filter-select" aria-label="Date format">' +
              '<option value="medium"' + (settings.dateFormat === 'medium' ? ' selected' : '') + '>Nov 26, 2026</option>' +
              '<option value="iso"' + (settings.dateFormat === 'iso' ? ' selected' : '') + '>2026-11-26</option>' +
            '</select>' +
          '</div>' +
        '</div>' +
      '</div>' +
      dataManagementHtml +
    '</div>';

  const compactEl = container.querySelector('#setting-compact-tables');
  const confirmEl = container.querySelector('#setting-confirm-status');
  const dateFormatEl = container.querySelector('#setting-date-format');

  function savePrefs() {
    Storage.saveSettings({
      compactTables: compactEl.checked,
      confirmStatusChange: confirmEl.checked,
      dateFormat: dateFormatEl.value
    });
    UI.applySettingsToBody();
    UI.showToast('Preferences saved.', 'success');
  }

  compactEl.addEventListener('change', savePrefs);
  confirmEl.addEventListener('change', savePrefs);
  dateFormatEl.addEventListener('change', savePrefs);

  if (UI.isAdminRole(session.role)) {
    const exportBtn = container.querySelector('#settings-export-btn');
    if (exportBtn) {
      exportBtn.addEventListener('click', async function () {
        exportBtn.disabled = true;
        try {
          const exportData = await API.exportWorkspace();
          const payload = JSON.stringify(exportData, null, 2);
          const blob = new Blob([payload], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = 'taskflow-backup-' + new Date().toISOString().slice(0, 10) + '.json';
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          URL.revokeObjectURL(url);
          UI.showToast('Workspace data exported.', 'success');
        } catch (err) {
          UI.showToast(err.message || 'Failed to export workspace data.', 'error');
        } finally {
          exportBtn.disabled = false;
        }
      });
    }
  }
}

export const Tasks = {
  TASK_STATUSES,
  TASK_PRIORITIES,
  getTaskStatusLabel,
  updateTaskStatusAndProgress,
  addTaskComment,
  renderTaskDetailsView,
  renderProfileView,
  renderSettingsView
};

window.CTM = window.CTM || {};
window.CTM.Tasks = Tasks;
