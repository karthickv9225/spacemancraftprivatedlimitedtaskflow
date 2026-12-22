/**
 * Firebase Authentication & Cloud Firestore Data Layer for TaskFlow.
 * Enforces blueprint constraints, structured Firestore error handling,
 * and real-time onSnapshot listeners across Admin & Employee dashboards.
 */
import {
  EmailAuthProvider,
  OperationType,
  addDoc,
  auth,
  collection,
  createEmployeeAuthUser,
  createUserWithEmailAndPassword,
  db,
  deleteDoc,
  doc,
  firebaseConfig,
  getDoc,
  getDocFromServer,
  getDocs,
  getIdToken,
  handleFirestoreError,
  meetingsDatabaseId,
  meetingsDb,
  onSnapshot,
  orderBy,
  query,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  serverTimestamp,
  setDoc,
  signInWithEmailAndPassword,
  signOut,
  updateDoc,
  updatePassword,
  updateProfile,
  where,
  writeBatch
} from './firebase.js';

const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^\d{2}:\d{2}$/;

export const MEETING_HEARTBEAT_INTERVAL_MS = 45 * 1000;
export const MEETING_STALE_TTL_MS = 3 * 60 * 1000;

function toIso(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function clampString(val, maxLen) {
  return String(val || '').trim().slice(0, maxLen);
}

function isAdminRole(role) {
  const clean = String(role || '').trim().toLowerCase();
  return clean === 'admin' || clean === 'administrator';
}

function isTeamLeadRole(role) {
  const clean = String(role || '').trim().toLowerCase();
  return clean === 'team_lead' || clean === 'team lead' || clean === 'team-lead' || clean === 'teamlead';
}

function isManagerRole(role) {
  return isAdminRole(role) || isTeamLeadRole(role);
}

function parseAllowedRole(rawRole) {
  const lower = clampString(rawRole, 80).toLowerCase();
  if (lower === 'admin' || lower === 'administrator') return 'admin';
  if (lower === 'team_lead' || lower === 'team lead' || lower === 'team-lead' || lower === 'teamlead') {
    return 'team_lead';
  }
  if (lower === 'employee') return 'employee';
  if (lower === 'intern') return 'intern';
  return '';
}

function normalizeRoleValue(rawRole, fallback = 'employee') {
  const parsed = parseAllowedRole(rawRole);
  if (parsed) return parsed;
  return parseAllowedRole(fallback) || 'employee';
}

function defaultDesignationForRole(role) {
  const normalized = normalizeRoleValue(role, 'employee');
  if (normalized === 'admin') return 'Administrator';
  if (normalized === 'team_lead') return 'Team Lead';
  if (normalized === 'intern') return 'Intern';
  return 'Employee';
}

function mapUserDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    uid: data.uid || snap.id,
    employeeId: data.employeeId || '',
    name: data.name || '',
    email: data.email || '',
    role: data.role || 'employee',
    department: data.department || '',
    designation: data.designation || '',
    joiningDate: data.joiningDate || '',
    status: data.status || 'Active',
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt)
  };
}

function mapTaskDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    taskCode: data.taskCode || snap.id,
    title: data.title || '',
    description: data.description || '',
    assignedTo: data.assignedTo || '',
    assignedToName: data.assignedToName || 'Unassigned',
    assignedEmployeeCode: data.assignedEmployeeCode || '',
    createdBy: data.createdBy || '',
    priority: data.priority || 'Medium',
    status: data.status || 'To Do',
    startDate: data.startDate || '',
    dueDate: data.dueDate || '',
    progress: Number(data.progress || 0),
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt)
  };
}

function mapCommentDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    taskId: data.taskId || '',
    authorId: data.authorId || '',
    authorName: data.authorName || '',
    authorRole: data.authorRole || 'employee',
    message: data.message || '',
    createdAt: toIso(data.createdAt)
  };
}

function mapActivityDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    taskId: data.taskId || '',
    assignedTo: data.assignedTo || '',
    taskOwnerId: data.taskOwnerId || '',
    actorId: data.actorId || '',
    actorName: data.actorName || '',
    action: data.action || '',
    createdAt: toIso(data.createdAt)
  };
}

function mapDirectoryMemberDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    uid: data.uid || snap.id,
    employeeId: data.employeeId || '',
    name: data.name || '',
    role: data.role || 'employee',
    designation: data.designation || '',
    status: data.status || 'Active',
    updatedAt: toIso(data.updatedAt)
  };
}

function mapMeetingDoc(snap) {
  const data = snap.data() || {};
  const participantIds = Array.isArray(data.participantIds) ? data.participantIds : [];
  const participantNames = Array.isArray(data.participantNames) ? data.participantNames : [];
  const participantEmployeeIds = Array.isArray(data.participantEmployeeIds) ? data.participantEmployeeIds : [];
  const activeParticipantIds = Array.isArray(data.activeParticipantIds) ? data.activeParticipantIds : [];
  let status = data.status || 'Upcoming';
  if (status === 'Active') status = 'Ongoing';
  if (status === 'Ended') status = 'Completed';
  return {
    id: snap.id,
    meetingCode: data.meetingCode || snap.id.slice(0, 8).toUpperCase(),
    title: data.title || '',
    agenda: data.agenda || data.notes || '',
    meetingDate: data.meetingDate || (data.createdAt ? toIso(data.createdAt).slice(0, 10) : ''),
    startTime: data.startTime || '09:00',
    meetingType: data.meetingType === 'In-person' ? 'In-person' : 'Online',
    meetUrl: data.meetUrl || '',
    status,
    createdBy: data.createdBy || '',
    createdByName: data.createdByName || '',
    participantIds,
    participantNames,
    participantEmployeeIds,
    activeParticipantIds,
    startedAt: toIso(data.startedAt),
    endedAt: toIso(data.endedAt),
    isRecording: Boolean(data.isRecording),
    recordingStartedBy: data.recordingStartedBy || '',
    recordingStartedByName: data.recordingStartedByName || '',
    recordingConsentMessage: data.recordingConsentMessage || '',
    momStatus: data.momStatus || 'none',
    momError: data.momError || '',
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt)
  };
}

function mapMeetingParticipantDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    uid: data.uid || snap.id,
    employeeId: data.employeeId || '',
    name: data.name || '',
    role: data.role || 'employee',
    designation: data.designation || '',
    inRoom: Boolean(data.inRoom),
    hasJoined: Boolean(data.hasJoined),
    joinedAt: toIso(data.joinedAt),
    leftAt: toIso(data.leftAt),
    updatedAt: toIso(data.updatedAt)
  };
}

function mapMeetingMessageDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    meetingId: data.meetingId || '',
    senderId: data.senderId || '',
    senderName: data.senderName || '',
    senderRole: data.senderRole || 'employee',
    kind: data.kind === 'system' ? 'system' : 'chat',
    text: data.text || '',
    createdAt: toIso(data.createdAt)
  };
}

function mapMeetingNoteDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    meetingId: data.meetingId || '',
    agenda: data.agenda || '',
    discussion: data.discussion || '',
    decisions: data.decisions || '',
    actionItems: data.actionItems || '',
    updatedBy: data.updatedBy || '',
    updatedByName: data.updatedByName || '',
    updatedAt: toIso(data.updatedAt)
  };
}

function mapMeetingMomDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    meetingId: data.meetingId || '',
    meetingTitle: data.meetingTitle || '',
    meetingDateTime: data.meetingDateTime || '',
    participants: Array.isArray(data.participants) ? data.participants : [],
    agenda: data.agenda || '',
    keyDiscussionPoints: Array.isArray(data.keyDiscussionPoints) ? data.keyDiscussionPoints : [],
    importantDecisions: Array.isArray(data.importantDecisions) ? data.importantDecisions : [],
    suggestions: Array.isArray(data.suggestions) ? data.suggestions : [],
    actionItems: Array.isArray(data.actionItems) ? data.actionItems : [],
    deadlines: Array.isArray(data.deadlines) ? data.deadlines : [],
    nextMeetingDate: data.nextMeetingDate || 'Not discussed',
    meetingSummary: data.meetingSummary || '',
    transcriptWordCount: Number.isFinite(Number(data.transcriptWordCount)) ? Number(data.transcriptWordCount) : 0,
    generatedByUid: data.generatedByUid || '',
    generatedByName: data.generatedByName || '',
    generatedAt: toIso(data.generatedAt),
    savedInFirestore: true
  };
}

function mapMeetingSignalDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    meetingId: data.meetingId || '',
    senderId: data.senderId || '',
    recipientId: data.recipientId || '',
    callId: data.callId || '',
    type: data.type || '',
    payload: data.payload && typeof data.payload === 'object' ? data.payload : {},
    seq: Number.isFinite(Number(data.seq)) ? Number(data.seq) : 0,
    createdAt: toIso(data.createdAt)
  };
}

function mapNotificationDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    recipientId: data.recipientId || '',
    taskId: data.taskId || '',
    title: data.title || '',
    message: data.message || '',
    type: data.type || 'task_assigned',
    read: Boolean(data.read),
    actorId: data.actorId || '',
    createdAt: toIso(data.createdAt)
  };
}

function sortDescByCreatedAt(items) {
  return [...items].sort((a, b) => {
    const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return tB - tA;
  });
}

function sortAscByCreatedAt(items) {
  return [...items].sort((a, b) => {
    const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return tA - tB;
  });
}

function formatFirebaseAuthError(err) {
  const code = err && err.code ? err.code : '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Invalid email or password.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/email-already-in-use':
      return 'An account with this email address already exists.';
    case 'auth/weak-password':
      return 'Password must be at least 6 characters long.';
    case 'auth/too-many-requests':
      return 'Too many failed sign-in attempts. Please wait a moment and try again.';
    case 'auth/user-disabled':
      return 'This account has been disabled in Firebase Authentication.';
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is disabled in Firebase Console. Enable Email/Password under Authentication -> Sign-in method.';
    case 'auth/network-request-failed':
      return 'Network error communicating with Firebase. Check your connection and try again.';
    case 'auth/requires-recent-login':
      return 'Please re-enter your current password to complete this security-sensitive update.';
    default:
      return (err && err.message) || 'Authentication request failed.';
  }
}

export async function getAuthStatus() {
  const configured = Boolean(firebaseConfig && firebaseConfig.projectId && firebaseConfig.apiKey);
  if (!configured) {
    return {
      firebaseConnected: false,
      firebaseConfigured: false,
      adminInitialized: false,
      error: 'Firebase configuration is missing.'
    };
  }
  try {
    const snap = await getDoc(doc(db, 'meta', 'workspace'));
    return {
      firebaseConnected: true,
      firebaseConfigured: true,
      adminInitialized: snap.exists()
    };
  } catch (err) {
    return {
      firebaseConnected: false,
      firebaseConfigured: true,
      adminInitialized: false,
      error: err && err.message ? err.message : 'Unable to reach Cloud Firestore.'
    };
  }
}

export async function setupAdmin(payload) {
  const name = clampString(payload && payload.name, 100);
  const email = clampString(payload && payload.email, 254).toLowerCase();
  const password = String((payload && payload.password) || '');

  if (!name || !email || password.length < 6) {
    throw new Error('Administrator name, valid email, and password (min 6 characters) are required.');
  }

  let credential;
  try {
    credential = await createUserWithEmailAndPassword(auth, email, password);
  } catch (err) {
    throw new Error(formatFirebaseAuthError(err));
  }

  const user = credential.user;
  try {
    await updateProfile(user, { displayName: name });
  } catch (_err) {
    // Non-fatal display name sync
  }

  const today = new Date().toISOString().slice(0, 10);
  const batch = writeBatch(db);
  batch.set(doc(db, 'meta', 'workspace'), {
    adminInitialized: true,
    createdAt: serverTimestamp()
  });
  batch.set(doc(db, 'users', user.uid), {
    uid: user.uid,
    employeeId: 'ADM-001',
    name,
    email,
    role: 'admin',
    department: 'Management',
    designation: 'Administrator',
    joiningDate: today,
    status: 'Active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });

  batch.set(doc(db, 'directory', user.uid), {
    uid: user.uid,
    employeeId: 'ADM-001',
    name,
    role: 'admin',
    designation: 'Administrator',
    status: 'Active',
    updatedAt: serverTimestamp()
  });

  try {
    await batch.commit();
  } catch (err) {
    // Roll back auth creation if workspace was already initialized by someone else
    try {
      await signOut(auth);
    } catch (_e) {
      // ignore
    }
    handleFirestoreError(err, OperationType.WRITE, 'meta/workspace');
  }

  const userSnap = await getDoc(doc(db, 'users', user.uid));
  return { user: mapUserDoc(userSnap) };
}

export async function login(email, password) {
  const cleanEmail = clampString(email, 254).toLowerCase();
  const cleanPassword = String(password || '');

  let credential;
  try {
    credential = await signInWithEmailAndPassword(auth, cleanEmail, cleanPassword);
  } catch (err) {
    throw new Error(formatFirebaseAuthError(err));
  }

  const uid = credential.user.uid;
  let userSnap;
  try {
    userSnap = await getDoc(doc(db, 'users', uid));
  } catch (err) {
    await signOut(auth);
    handleFirestoreError(err, OperationType.GET, `users/${uid}`);
  }

  if (!userSnap.exists()) {
    await signOut(auth);
    throw new Error('Your account profile was not found. Ask an administrator to add your account.');
  }

  const user = mapUserDoc(userSnap);
  if (user.status === 'Inactive') {
    await signOut(auth);
    throw new Error('Your account has been deactivated. Contact an administrator.');
  }

  return { user };
}

export async function logout() {
  await signOut(auth);
}

async function fetchDocFresh(docRef) {
  try {
    return await getDocFromServer(docRef);
  } catch (err) {
    const code = err && err.code ? err.code : '';
    const msg = err && err.message ? err.message : '';
    if (code === 'unavailable' || msg.includes('offline')) {
      return await getDoc(docRef);
    }
    throw err;
  }
}

async function fetchUserDocFresh(uid) {
  return fetchDocFresh(doc(db, 'users', uid));
}

export async function getMe() {
  await auth.authStateReady();
  const currentUser = auth.currentUser;
  if (!currentUser) {
    return { user: null };
  }

  try {
    const userSnap = await fetchUserDocFresh(currentUser.uid);
    if (!userSnap.exists()) {
      await signOut(auth);
      return { user: null };
    }
    const user = mapUserDoc(userSnap);
    if (user.status === 'Inactive') {
      await signOut(auth);
      return { user: null };
    }
    return { user };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${currentUser.uid}`);
  }
}

export async function refreshUserProfile(targetUid) {
  await auth.authStateReady();
  const currentUser = auth.currentUser;
  if (!currentUser) {
    return { user: null };
  }
  const uid = clampString(targetUid, 128) || currentUser.uid;
  if (!ID_PATTERN.test(uid)) {
    throw new Error('Invalid user ID.');
  }
  try {
    const userSnap = await fetchUserDocFresh(uid);
    if (!userSnap.exists()) {
      return { user: null };
    }
    return { user: mapUserDoc(userSnap) };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}`);
  }
}

export function subscribeCurrentUser(uid, onUpdate, onError) {
  const cleanUid = clampString(uid, 128);
  if (!cleanUid || !ID_PATTERN.test(cleanUid)) {
    return () => {};
  }
  return onSnapshot(
    doc(db, 'users', cleanUid),
    (snap) => {
      if (snap.exists() && typeof onUpdate === 'function') {
        onUpdate(mapUserDoc(snap));
      }
    },
    (err) => {
      if (typeof onError === 'function') {
        onError(err);
      } else {
        try {
          handleFirestoreError(err, OperationType.GET, `users/${cleanUid}`);
        } catch (_logged) {
          // Listener error logged via handleFirestoreError
        }
      }
    }
  );
}

export async function updateCurrentProfile(payload) {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('You must be signed in to update your profile.');
  }

  const name = clampString(payload && payload.name, 100);
  if (!name) {
    throw new Error('Full name is required.');
  }

  const newPassword = payload && payload.newPassword ? String(payload.newPassword) : '';
  const currentPassword = payload && payload.currentPassword ? String(payload.currentPassword) : '';

  if (newPassword && newPassword.length < 6) {
    throw new Error('New password must be at least 6 characters long.');
  }

  if (newPassword) {
    try {
      if (currentPassword && currentUser.email) {
        const cred = EmailAuthProvider.credential(currentUser.email, currentPassword);
        await reauthenticateWithCredential(currentUser, cred);
      }
      await updatePassword(currentUser, newPassword);
    } catch (err) {
      const code = err && err.code ? err.code : '';
      const message =
        currentPassword && (code === 'auth/invalid-credential' || code === 'auth/wrong-password')
          ? 'Current password is incorrect.'
          : formatFirebaseAuthError(err);
      const error = new Error(message);
      error.code = code;
      throw error;
    }
  }

  try {
    const userSnap = await getDoc(doc(db, 'users', currentUser.uid));
    if (userSnap.exists()) {
      const currentData = mapUserDoc(userSnap);
      const batch = writeBatch(db);
      batch.update(doc(db, 'users', currentUser.uid), {
        name,
        updatedAt: serverTimestamp()
      });
      batch.set(doc(db, 'directory', currentUser.uid), {
        uid: currentUser.uid,
        employeeId: clampString(currentData.employeeId, 32).toUpperCase(),
        name,
        role: normalizeRoleValue(currentData.role, 'employee'),
        designation: clampString(currentData.designation, 80) || defaultDesignationForRole(currentData.role),
        status: currentData.status === 'Inactive' ? 'Inactive' : 'Active',
        updatedAt: serverTimestamp()
      });
      await batch.commit();
    } else {
      await updateDoc(doc(db, 'users', currentUser.uid), {
        name,
        updatedAt: serverTimestamp()
      });
    }
    await updateProfile(currentUser, { displayName: name });
    const updatedSnap = await getDoc(doc(db, 'users', currentUser.uid));
    return { user: mapUserDoc(updatedSnap) };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${currentUser.uid}`);
  }
}

export function computeEmployeeStats(employees, tasks) {
  const today = new Date().toISOString().slice(0, 10);
  return employees.map((emp) => {
    const empTasks = tasks.filter((t) => t.assignedTo === emp.id);
    const totalTasks = empTasks.length;
    const completedTasks = empTasks.filter((t) => t.status === 'Completed').length;
    const overdueTasks = empTasks.filter(
      (t) => t.status !== 'Completed' && t.dueDate && String(t.dueDate).slice(0, 10) < today
    ).length;
    const avgCompletion =
      totalTasks > 0
        ? Math.round(empTasks.reduce((sum, t) => sum + Number(t.progress || 0), 0) / totalTasks)
        : 0;
    return {
      ...emp,
      stats: { totalTasks, completedTasks, overdueTasks, avgCompletion }
    };
  });
}

export function computeDashboardCounts(employees, tasks) {
  const totalEmployees = (employees || []).length;
  const totalTasks = (tasks || []).length;
  const pendingTasks = (tasks || []).filter((t) => t.status === 'To Do' || t.status === 'Pending').length;
  const inProgressTasks = (tasks || []).filter((t) => t.status === 'In Progress' || t.status === 'Review').length;
  const blockedTasks = (tasks || []).filter((t) => t.status === 'Blocked').length;
  const completedTasks = (tasks || []).filter((t) => t.status === 'Completed').length;

  return {
    totalEmployees,
    totalTasks,
    myTotalTasks: totalTasks,
    pendingTasks,
    inProgressTasks,
    blockedTasks,
    completedTasks
  };
}

export function subscribeUsers(onData, onError) {
  return onSnapshot(
    collection(db, 'users'),
    (snapshot) => {
      onData(sortDescByCreatedAt(snapshot.docs.map(mapUserDoc)));
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, 'users');
    }
  );
}

export function subscribeEmployees(onData, onError) {
  return onSnapshot(
    collection(db, 'users'),
    (snapshot) => {
      const all = snapshot.docs.map(mapUserDoc).filter((u) => !isAdminRole(u.role));
      onData(sortDescByCreatedAt(all));
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, 'users');
    }
  );
}

export function subscribeTasks(session, onData, onError) {
  const ref =
    isManagerRole(session && session.role)
      ? collection(db, 'tasks')
      : query(collection(db, 'tasks'), where('assignedTo', '==', session.uid));

  return onSnapshot(
    ref,
    (snapshot) => {
      onData(sortDescByCreatedAt(snapshot.docs.map(mapTaskDoc)));
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, 'tasks');
    }
  );
}

export async function syncDirectoryMember(userProfile) {
  if (!userProfile || !userProfile.uid) return;
  try {
    await setDoc(doc(db, 'directory', userProfile.uid), {
      uid: userProfile.uid,
      employeeId: clampString(userProfile.employeeId, 32).toUpperCase(),
      name: clampString(userProfile.name, 100) || 'Team Member',
      role: normalizeRoleValue(userProfile.role, 'employee'),
      designation:
        clampString(userProfile.designation, 80) || defaultDesignationForRole(userProfile.role),
      status: userProfile.status === 'Inactive' ? 'Inactive' : 'Active',
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    console.warn('[TaskFlow] Could not sync directory profile:', err);
  }
}

export async function syncAllUsersToDirectory() {
  try {
    const snap = await getDocs(collection(db, 'users'));
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const batch = writeBatch(db);
      const chunk = docs.slice(i, i + 400);
      chunk.forEach((d) => {
        const u = mapUserDoc(d);
        batch.set(doc(db, 'directory', u.uid), {
          uid: u.uid,
          employeeId: clampString(u.employeeId, 32).toUpperCase(),
          name: clampString(u.name, 100) || 'Team Member',
          role: normalizeRoleValue(u.role, 'employee'),
          designation: clampString(u.designation, 80) || defaultDesignationForRole(u.role),
          status: u.status === 'Inactive' ? 'Inactive' : 'Active',
          updatedAt: serverTimestamp()
        });
      });
      await batch.commit();
    }
  } catch (err) {
    console.warn('[TaskFlow] Could not sync all users to directory:', err);
  }
}

export function subscribeDirectory(onData, onError) {
  const ref = query(collection(db, 'directory'), where('status', '==', 'Active'));
  return onSnapshot(
    ref,
    (snapshot) => {
      const list = snapshot.docs.map(mapDirectoryMemberDoc).sort((a, b) => {
        const aAdmin = isAdminRole(a.role);
        const bAdmin = isAdminRole(b.role);
        if (aAdmin !== bAdmin) return aAdmin ? -1 : 1;
        const aLead = isTeamLeadRole(a.role);
        const bLead = isTeamLeadRole(b.role);
        if (aLead !== bLead) return aLead ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      onData(list);
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, 'directory');
    }
  );
}

export function subscribeMeetings(session, onData, onError) {
  const ref = query(
    collection(meetingsDb, 'meetings'),
    where('participantIds', 'array-contains', session.uid)
  );

  return onSnapshot(
    ref,
    (snapshot) => {
      const items = snapshot.docs.map(mapMeetingDoc).sort((a, b) => {
        const aKey = `${a.meetingDate || ''}T${a.startTime || '00:00'}`;
        const bKey = `${b.meetingDate || ''}T${b.startTime || '00:00'}`;
        if (aKey !== bKey) return bKey.localeCompare(aKey);
        return (b.createdAt || '').localeCompare(a.createdAt || '');
      });
      onData(items);
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, 'meetings', 'subscribeMeetings');
    }
  );
}

export function subscribeNotifications(uid, onData, onError) {
  const cleanUid = clampString(uid, 128);
  if (!cleanUid || !ID_PATTERN.test(cleanUid)) {
    if (typeof onData === 'function') onData([]);
    return () => {};
  }
  const ref = query(collection(db, 'notifications'), where('recipientId', '==', cleanUid));
  return onSnapshot(
    ref,
    (snapshot) => {
      onData(sortDescByCreatedAt(snapshot.docs.map(mapNotificationDoc)));
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, 'notifications', 'subscribeNotifications');
    }
  );
}

export async function markNotificationRead(notificationId) {
  const cleanId = clampString(notificationId, 128);
  if (!cleanId || !ID_PATTERN.test(cleanId)) return;
  try {
    await updateDoc(doc(db, 'notifications', cleanId), { read: true });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `notifications/${cleanId}`, 'markNotificationRead');
  }
}

export async function markAllNotificationsRead(notifications) {
  const unread = (Array.isArray(notifications) ? notifications : []).filter((n) => n && n.id && !n.read);
  if (unread.length === 0) return;
  try {
    for (let i = 0; i < unread.length; i += 400) {
      const batch = writeBatch(db);
      unread.slice(i, i + 400).forEach((n) => {
        batch.update(doc(db, 'notifications', n.id), { read: true });
      });
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, 'notifications', 'markAllNotificationsRead');
  }
}

export function subscribeMeetingRoom(meetingId, onData, onError) {
  const meetingPath = `meetings/${meetingId}`;
  const participantsPath = `meetings/${meetingId}/participants`;
  const messagesPath = `meetings/${meetingId}/messages`;
  const notesPath = `meetings/${meetingId}/notes/shared`;
  const momPath = `meetings/${meetingId}/mom/latest`;

  let meetingState = undefined;
  let participantsState = [];
  let messagesState = [];
  let notesState = null;
  let transcriptNoteState = null;
  let momState = null;
  let notesError = '';
  let momError = '';
  let meetingLoaded = false;

  const emit = () => {
    if (!meetingLoaded) return;
    onData({
      meeting: meetingState,
      participants: [...participantsState].sort((a, b) => {
        if (a.inRoom !== b.inRoom) return a.inRoom ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
      messages: sortAscByCreatedAt(messagesState),
      notes: notesState,
      notesError,
      transcriptNote: transcriptNoteState,
      transcriptText: (transcriptNoteState && transcriptNoteState.discussion) || '',
      transcripts: [],
      mom: momState,
      momError
    });
  };

  const reportListenerError = (err, operationType, path) => {
    try {
      handleFirestoreError(err, operationType, path, 'subscribeMeetingRoom');
    } catch (wrappedErr) {
      if (wrappedErr && typeof wrappedErr === 'object') {
        wrappedErr.firestorePath = path;
        wrappedErr.operationType = operationType;
        wrappedErr.functionName = 'subscribeMeetingRoom';
      }
      if (typeof onError === 'function') {
        onError(wrappedErr);
      } else {
        throw wrappedErr;
      }
    }
  };

  const unsubMeeting = onSnapshot(
    doc(meetingsDb, 'meetings', meetingId),
    (snap) => {
      meetingLoaded = true;
      meetingState = snap.exists() ? mapMeetingDoc(snap) : null;
      emit();
    },
    (err) => {
      reportListenerError(err, OperationType.GET, meetingPath);
    }
  );

  const unsubParticipants = onSnapshot(
    collection(meetingsDb, 'meetings', meetingId, 'participants'),
    (snap) => {
      participantsState = snap.docs.map(mapMeetingParticipantDoc);
      emit();
    },
    (err) => {
      reportListenerError(err, OperationType.LIST, participantsPath);
    }
  );

  const unsubMessages = onSnapshot(
    query(collection(meetingsDb, 'meetings', meetingId, 'messages'), orderBy('createdAt', 'asc')),
    (snap) => {
      messagesState = snap.docs.map(mapMeetingMessageDoc);
      emit();
    },
    (err) => {
      reportListenerError(err, OperationType.LIST, messagesPath);
    }
  );

  const unsubNotes = onSnapshot(
    doc(meetingsDb, 'meetings', meetingId, 'notes', 'shared'),
    (snap) => {
      notesError = '';
      notesState = snap.exists() ? mapMeetingNoteDoc(snap) : null;
      emit();
    },
    (err) => {
      console.error(`[TaskFlow] Firestore listener error on ${notesPath}:`, err);
      notesError = (err && err.message) || `Permission denied reading ${notesPath}.`;
      emit();
    }
  );

  const unsubTranscriptNote = onSnapshot(
    doc(meetingsDb, 'meetings', meetingId, 'notes', 'transcript'),
    (snap) => {
      transcriptNoteState = snap.exists() ? mapMeetingNoteDoc(snap) : null;
      emit();
    },
    () => {
      transcriptNoteState = null;
    }
  );

  const unsubMom = onSnapshot(
    doc(meetingsDb, 'meetings', meetingId, 'mom', 'latest'),
    (snap) => {
      momError = '';
      momState = snap.exists() ? mapMeetingMomDoc(snap) : null;
      emit();
    },
    (err) => {
      console.error(`[TaskFlow] Firestore listener error on ${momPath}:`, err);
      momError = (err && err.message) || `Permission denied reading ${momPath}.`;
      emit();
    }
  );

  return () => {
    unsubMeeting();
    unsubParticipants();
    unsubMessages();
    unsubNotes();
    unsubTranscriptNote();
    unsubMom();
  };
}

export function subscribeTaskDetails(taskId, onData, onError, session = null) {
  let taskState = undefined;
  let commentsState = [];
  let activitiesState = [];
  let taskLoaded = false;

  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  const isManagerCaller = Boolean(session && isManagerRole(session.role));

  const emit = () => {
    if (!taskLoaded) return;
    onData({
      task: taskState,
      comments: sortAscByCreatedAt(commentsState),
      activities: sortDescByCreatedAt(activitiesState)
    });
  };

  const unsubTask = onSnapshot(
    doc(db, 'tasks', taskId),
    (snap) => {
      taskLoaded = true;
      taskState = snap.exists() ? mapTaskDoc(snap) : null;
      emit();
    },
    (err) => {
      if (onError) onError(err);
    }
  );

  const unsubComments = onSnapshot(
    collection(db, 'tasks', taskId, 'comments'),
    (snap) => {
      commentsState = snap.docs.map(mapCommentDoc);
      emit();
    },
    (err) => {
      console.warn(`[TaskFlow] Could not load comments for tasks/${taskId}:`, err);
      commentsState = [];
      emit();
    }
  );

  let unsubActivities = () => {};
  if (isManagerCaller || actorUid) {
    const activitiesRef = isManagerCaller
      ? query(collection(db, 'taskActivities'), where('taskId', '==', taskId))
      : query(
          collection(db, 'taskActivities'),
          where('taskId', '==', taskId),
          where('assignedTo', '==', actorUid)
        );
    unsubActivities = onSnapshot(
      activitiesRef,
      (snap) => {
        activitiesState = snap.docs.map(mapActivityDoc);
        emit();
      },
      (err) => {
        console.warn(`[TaskFlow] Could not load activity history for tasks/${taskId}:`, err);
        activitiesState = [];
        emit();
      }
    );
  }

  return () => {
    unsubTask();
    unsubComments();
    unsubActivities();
  };
}

export async function listEmployees() {
  try {
    const snap = await getDocs(collection(db, 'users'));
    const list = snap.docs.map(mapUserDoc).filter((u) => !isAdminRole(u.role));
    return { employees: sortDescByCreatedAt(list) };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'users');
  }
}

export async function getNextEmployeeId() {
  const snap = await getDocs(collection(db, 'users'));
  const allUsers = snap.docs.map(mapUserDoc);
  let maxNum = 0;
  for (const emp of allUsers) {
    const m = /^EMP-(\d+)$/i.exec(emp.employeeId || '');
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  const next = String(maxNum + 1).padStart(3, '0');
  return { nextEmployeeId: `EMP-${next}` };
}

export async function createEmployee(payload) {
  let employeeId = clampString(payload.employeeId, 32).toUpperCase();
  if (!employeeId) {
    const nextRes = await getNextEmployeeId();
    employeeId = nextRes.nextEmployeeId || 'EMP-001';
  }
  const name = clampString(payload.name, 100);
  const email = clampString(payload.email, 254).toLowerCase();
  const password = String(payload.password || '');
  const hasRoleInput = payload.role !== undefined && payload.role !== null && String(payload.role).trim() !== '';
  const role = hasRoleInput ? parseAllowedRole(payload.role) : 'employee';
  const department = clampString(payload.department, 80) || 'General';
  const designation = clampString(payload.designation, 80);
  const joiningDate = clampString(payload.joiningDate, 10) || new Date().toISOString().slice(0, 10);
  const status = payload.status === 'Inactive' ? 'Inactive' : 'Active';

  if (!ID_PATTERN.test(employeeId)) {
    throw new Error('Employee ID may only contain letters, numbers, hyphens, and underscores.');
  }
  if (!DATE_PATTERN.test(joiningDate)) {
    throw new Error('Joining date must use YYYY-MM-DD format.');
  }
  if (!role) {
    throw new Error('Role must be "admin", "team_lead", "employee", or "intern".');
  }
  if (!name || !email || !designation || password.length < 6) {
    throw new Error('Please fill in all required employee fields (password min 6 chars).');
  }

  if (auth.currentUser) {
    const callerSnap = await fetchUserDocFresh(auth.currentUser.uid);
    const callerRole = callerSnap.exists() ? parseAllowedRole((callerSnap.data() || {}).role) : '';
    if (callerRole === 'team_lead' && role !== 'employee' && role !== 'intern') {
      throw new Error('Team Leads can only create Employee or Intern accounts.');
    }
    if (callerRole !== 'admin' && callerRole !== 'team_lead') {
      throw new Error('Only an Admin or Team Lead can create accounts.');
    }
  }

  const usersSnap = await getDocs(collection(db, 'users'));
  const allUsers = usersSnap.docs.map(mapUserDoc);
  if (allUsers.some((e) => (e.employeeId || '').toUpperCase() === employeeId)) {
    throw new Error(`Employee ID ${employeeId} is already in use.`);
  }
  if (allUsers.some((e) => (e.email || '').toLowerCase() === email)) {
    throw new Error(`An employee with email ${email} already exists.`);
  }

  let newUid;
  try {
    newUid = await createEmployeeAuthUser(email, password);
  } catch (err) {
    throw new Error(formatFirebaseAuthError(err));
  }

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', newUid), {
      uid: newUid,
      employeeId,
      name,
      email,
      role,
      department,
      designation,
      joiningDate,
      status,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
    batch.set(doc(db, 'directory', newUid), {
      uid: newUid,
      employeeId,
      name,
      role,
      designation,
      status,
      updatedAt: serverTimestamp()
    });
    await batch.commit();
    const createdSnap = await getDoc(doc(db, 'users', newUid));
    return { employee: mapUserDoc(createdSnap) };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `users/${newUid}`);
  }
}

export async function updateEmployee(uid, updates) {
  const name = clampString(updates.name, 100);
  const email = clampString(updates.email, 254).toLowerCase();
  const department = clampString(updates.department, 80);
  const designation = clampString(updates.designation, 80);
  const joiningDate = clampString(updates.joiningDate, 10);
  const status = updates.status === 'Inactive' ? 'Inactive' : 'Active';
  const hasRoleUpdate = updates.role !== undefined && updates.role !== null && String(updates.role).trim() !== '';
  const parsedRequestedRole = hasRoleUpdate ? parseAllowedRole(updates.role) : '';

  if (hasRoleUpdate && !parsedRequestedRole) {
    throw new Error('Role must be "admin", "team_lead", "employee", or "intern".');
  }

  let existingSnap;
  try {
    existingSnap = await getDoc(doc(db, 'users', uid));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}`);
  }

  if (!existingSnap.exists()) {
    throw new Error('Employee record not found.');
  }

  const current = mapUserDoc(existingSnap);
  const currentRole = normalizeRoleValue(current.role, 'employee');
  const nextRole = hasRoleUpdate ? parsedRequestedRole : currentRole;

  if (nextRole !== 'admin' && nextRole !== 'team_lead' && nextRole !== 'employee' && nextRole !== 'intern') {
    throw new Error('Role must be "admin", "team_lead", "employee", or "intern".');
  }

  if (auth.currentUser && uid === auth.currentUser.uid && nextRole !== currentRole) {
    throw new Error('You cannot change your own role.');
  }

  if (auth.currentUser) {
    const callerSnap = await fetchUserDocFresh(auth.currentUser.uid);
    const callerRole = callerSnap.exists() ? parseAllowedRole((callerSnap.data() || {}).role) : '';
    if (callerRole === 'team_lead') {
      if (uid === auth.currentUser.uid || (currentRole !== 'employee' && currentRole !== 'intern')) {
        throw new Error('Team Leads can only edit Employee and Intern accounts.');
      }
      if (nextRole !== 'employee' && nextRole !== 'intern') {
        throw new Error('Team Leads can only assign Employee or Intern roles.');
      }
    } else if (callerRole !== 'admin') {
      throw new Error('Only an Admin or Team Lead can edit employee accounts.');
    }
  }

  const nextFields = {
    name: name || current.name,
    email: email || current.email,
    role: nextRole,
    department: department || current.department || 'General',
    designation: designation || current.designation,
    joiningDate: DATE_PATTERN.test(joiningDate)
      ? joiningDate
      : DATE_PATTERN.test(current.joiningDate)
        ? current.joiningDate
        : new Date().toISOString().slice(0, 10),
    status: updates.status ? status : current.status === 'Inactive' ? 'Inactive' : 'Active',
    updatedAt: serverTimestamp()
  };

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'users', uid), nextFields);
    batch.set(doc(db, 'directory', uid), {
      uid,
      employeeId: clampString(current.employeeId, 32).toUpperCase(),
      name: nextFields.name,
      role: nextRole,
      designation: nextFields.designation || defaultDesignationForRole(nextRole),
      status: nextFields.status,
      updatedAt: serverTimestamp()
    });

    if (nextFields.name !== current.name) {
      const assignedSnap = await getDocs(query(collection(db, 'tasks'), where('assignedTo', '==', uid)));
      assignedSnap.docs.forEach((taskDoc) => {
        batch.update(taskDoc.ref, {
          assignedToName: nextFields.name,
          updatedAt: serverTimestamp()
        });
      });
    }

    await batch.commit();
    const updatedSnap = await getDoc(doc(db, 'users', uid));
    return { employee: mapUserDoc(updatedSnap) };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
  }
}

export async function sendPasswordReset(email) {
  const cleanEmail = clampString(email, 254).toLowerCase();
  if (!cleanEmail) {
    throw new Error('Please enter your email address.');
  }
  try {
    await sendPasswordResetEmail(auth, cleanEmail);
  } catch (err) {
    if (err && err.code === 'auth/user-not-found') {
      throw new Error('No account found with this email address.');
    }
    throw new Error(formatFirebaseAuthError(err));
  }
}

export async function sendEmployeePasswordReset(email) {
  return sendPasswordReset(email);
}

export async function deleteEmployee(uid) {
  if (auth.currentUser) {
    if (uid === auth.currentUser.uid) {
      throw new Error('You cannot delete your own account.');
    }
    const [callerSnap, targetSnap] = await Promise.all([
      fetchUserDocFresh(auth.currentUser.uid),
      getDoc(doc(db, 'users', uid))
    ]);
    const callerRole = callerSnap.exists() ? parseAllowedRole((callerSnap.data() || {}).role) : '';
    const targetRole = targetSnap.exists() ? parseAllowedRole((targetSnap.data() || {}).role) : '';
    if (callerRole === 'team_lead') {
      if (targetRole !== 'employee' && targetRole !== 'intern') {
        throw new Error('Team Leads can only delete Employee and Intern accounts.');
      }
    } else if (callerRole !== 'admin') {
      throw new Error('Only an Admin or Team Lead can delete employee accounts.');
    }
  }

  try {
    const assignedSnap = await getDocs(query(collection(db, 'tasks'), where('assignedTo', '==', uid)));
    const batch = writeBatch(db);
    assignedSnap.docs.forEach((taskDoc) => {
      batch.update(taskDoc.ref, {
        assignedTo: '',
        assignedToName: 'Unassigned',
        assignedEmployeeCode: '',
        updatedAt: serverTimestamp()
      });
    });
    batch.delete(doc(db, 'users', uid));
    batch.delete(doc(db, 'directory', uid));
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${uid}`);
  }
}

export async function getEmployeeDetails(uid) {
  try {
    const [empSnap, taskSnap] = await Promise.all([
      getDoc(doc(db, 'users', uid)),
      getDocs(query(collection(db, 'tasks'), where('assignedTo', '==', uid)))
    ]);
    if (!empSnap.exists()) {
      throw new Error('Employee not found.');
    }
    return {
      employee: mapUserDoc(empSnap),
      tasks: sortDescByCreatedAt(taskSnap.docs.map(mapTaskDoc))
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}`);
  }
}

export async function getNextTaskCode() {
  try {
    const snap = await getDocs(collection(db, 'tasks'));
    let maxNum = 0;
    snap.docs.forEach((d) => {
      const code = (d.data() && d.data().taskCode) || '';
      const m = /^TSK-(\d+)$/i.exec(code);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxNum) maxNum = n;
      }
    });
    return { nextTaskCode: `TSK-${String(maxNum + 1).padStart(3, '0')}` };
  } catch (_err) {
    return { nextTaskCode: 'TSK-001' };
  }
}

export async function createTask(payload, session) {
  const taskCode = clampString(payload.taskCode, 32).toUpperCase();
  const title = clampString(payload.title, 160);
  const description = clampString(payload.description, 4000);
  const assignedTo = clampString(payload.assignedTo, 128);
  const priority = ['Low', 'Medium', 'High'].includes(payload.priority) ? payload.priority : 'Medium';
  const status = ['To Do', 'In Progress', 'Review', 'Blocked', 'Completed'].includes(payload.status)
    ? payload.status
    : 'To Do';
  const startDate = clampString(payload.startDate, 10);
  const dueDate = clampString(payload.dueDate, 10);
  const progress = status === 'Completed' ? 100 : Math.max(0, Math.min(100, Number(payload.progress) || 0));

  if (!ID_PATTERN.test(taskCode)) {
    throw new Error('Task ID may only contain letters, numbers, hyphens, and underscores.');
  }
  if (!title || !description || !DATE_PATTERN.test(startDate) || !DATE_PATTERN.test(dueDate)) {
    throw new Error('Please complete all required task fields.');
  }
  if (dueDate < startDate) {
    throw new Error('Due date cannot be earlier than start date.');
  }

  let assignedToName = 'Unassigned';
  let assignedEmployeeCode = '';
  if (assignedTo) {
    try {
      const empSnap = await getDoc(doc(db, 'users', assignedTo));
      if (!empSnap.exists()) {
        throw new Error('Selected employee does not exist.');
      }
      const empData = mapUserDoc(empSnap);
      assignedToName = empData.name;
      assignedEmployeeCode = empData.employeeId;
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `users/${assignedTo}`);
    }
  }

  const taskRef = doc(collection(db, 'tasks'));
  const taskPayload = {
    taskCode,
    title,
    description,
    assignedTo,
    assignedToName,
    assignedEmployeeCode,
    createdBy: session.uid,
    priority,
    status,
    startDate,
    dueDate,
    progress,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  try {
    await setDoc(taskRef, taskPayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `tasks/${taskRef.id}`);
  }

  const actionText = assignedTo
    ? `Created task ${taskCode} (${priority} priority) and assigned to ${assignedToName}`
    : `Created unassigned task ${taskCode} (${priority} priority)`;

  try {
    await addDoc(collection(db, 'taskActivities'), {
      taskId: taskRef.id,
      assignedTo,
      taskOwnerId: session.uid,
      actorId: session.uid,
      actorName: clampString(session.name, 100),
      action: clampString(actionText, 400),
      createdAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'taskActivities');
  }

  return { id: taskRef.id };
}

export async function updateTask(taskId, payload, session) {
  let existing;
  try {
    const snap = await getDoc(doc(db, 'tasks', taskId));
    if (!snap.exists()) throw new Error('Task not found.');
    existing = mapTaskDoc(snap);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `tasks/${taskId}`);
  }

  const title = clampString(payload.title, 160);
  const description = clampString(payload.description, 4000);
  const assignedTo = clampString(payload.assignedTo, 128);
  const priority = ['Low', 'Medium', 'High'].includes(payload.priority) ? payload.priority : existing.priority;
  const status = ['To Do', 'In Progress', 'Review', 'Blocked', 'Completed'].includes(payload.status)
    ? payload.status
    : existing.status;
  const startDate = clampString(payload.startDate, 10);
  const dueDate = clampString(payload.dueDate, 10);
  const progress = status === 'Completed' ? 100 : Math.max(0, Math.min(100, Number(payload.progress) || 0));

  if (!title || !description || !DATE_PATTERN.test(startDate) || !DATE_PATTERN.test(dueDate)) {
    throw new Error('Please fill in all required task fields.');
  }
  if (dueDate < startDate) {
    throw new Error('Due date cannot be earlier than start date.');
  }

  let assignedToName = 'Unassigned';
  let assignedEmployeeCode = '';
  if (assignedTo) {
    try {
      const empSnap = await getDoc(doc(db, 'users', assignedTo));
      if (!empSnap.exists()) throw new Error('Selected employee does not exist.');
      const emp = mapUserDoc(empSnap);
      assignedToName = emp.name;
      assignedEmployeeCode = emp.employeeId;
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `users/${assignedTo}`);
    }
  }

  try {
    await updateDoc(doc(db, 'tasks', taskId), {
      title,
      description,
      assignedTo,
      assignedToName,
      assignedEmployeeCode,
      priority,
      status,
      startDate,
      dueDate,
      progress,
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `tasks/${taskId}`);
  }

  const reassigned = assignedTo !== existing.assignedTo;
  const actionText = reassigned
    ? assignedTo
      ? `Reassigned ${existing.taskCode} to ${assignedToName}`
      : `Unassigned ${existing.taskCode}`
    : `Updated task details (${status}, ${progress}%)`;

  try {
    await addDoc(collection(db, 'taskActivities'), {
      taskId,
      assignedTo,
      taskOwnerId: existing.createdBy,
      actorId: session.uid,
      actorName: clampString(session.name, 100),
      action: clampString(actionText, 400),
      createdAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'taskActivities');
  }
}

export async function updateTaskProgress(taskId, { status, progress }, session) {
  let existing;
  try {
    const snap = await getDoc(doc(db, 'tasks', taskId));
    if (!snap.exists()) throw new Error('Task not found.');
    existing = mapTaskDoc(snap);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `tasks/${taskId}`);
  }

  const pct = status === 'Completed' ? 100 : Math.max(0, Math.min(100, Number(progress) || 0));

  try {
    await updateDoc(doc(db, 'tasks', taskId), {
      status,
      progress: pct,
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `tasks/${taskId}`);
  }

  try {
    await addDoc(collection(db, 'taskActivities'), {
      taskId,
      assignedTo: existing.assignedTo,
      taskOwnerId: existing.createdBy,
      actorId: session.uid,
      actorName: clampString(session.name, 100),
      action: clampString(`Updated status to ${status} (${pct}%)`, 400),
      createdAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'taskActivities');
  }
}

export async function addTaskComment(taskId, rawMessage, session) {
  const message = clampString(rawMessage, 2000);
  if (!message) {
    throw new Error('Please enter a comment before submitting.');
  }

  let existing;
  try {
    const snap = await getDoc(doc(db, 'tasks', taskId));
    if (!snap.exists()) throw new Error('Task not found.');
    existing = mapTaskDoc(snap);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `tasks/${taskId}`);
  }

  try {
    await addDoc(collection(db, 'tasks', taskId, 'comments'), {
      taskId,
      authorId: session.uid,
      authorName: clampString(session.name, 100),
      authorRole: normalizeRoleValue(session && session.role, 'employee'),
      message,
      createdAt: serverTimestamp()
    });
    await updateDoc(doc(db, 'tasks', taskId), {
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `tasks/${taskId}/comments`);
  }

  try {
    await addDoc(collection(db, 'taskActivities'), {
      taskId,
      assignedTo: existing.assignedTo,
      taskOwnerId: existing.createdBy,
      actorId: session.uid,
      actorName: clampString(session.name, 100),
      action: clampString(`Posted a comment: "${message.slice(0, 120)}"`, 400),
      createdAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'taskActivities');
  }
}

export async function deleteTask(taskId) {
  try {
    const [commentsSnap, activitiesSnap] = await Promise.all([
      getDocs(collection(db, 'tasks', taskId, 'comments')),
      getDocs(query(collection(db, 'taskActivities'), where('taskId', '==', taskId)))
    ]);

    const batch = writeBatch(db);
    commentsSnap.docs.forEach((d) => batch.delete(d.ref));
    activitiesSnap.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(doc(db, 'tasks', taskId));
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `tasks/${taskId}`);
  }
}

export async function exportWorkspace() {
  try {
    const [usersSnap, tasksSnap, activitiesSnap] = await Promise.all([
      getDocs(collection(db, 'users')),
      getDocs(collection(db, 'tasks')),
      getDocs(collection(db, 'taskActivities'))
    ]);
    return {
      exportedAt: new Date().toISOString(),
      projectId: firebaseConfig.projectId,
      users: usersSnap.docs.map(mapUserDoc),
      tasks: tasksSnap.docs.map(mapTaskDoc),
      taskActivities: activitiesSnap.docs.map(mapActivityDoc)
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'workspace-export');
  }
}

function generateUniqueMeetingCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `MTG-${suffix}`;
}

function normalizeMeetUrl(rawUrl) {
  const trimmed = clampString(rawUrl, 500);
  if (!trimmed) return '';
  if (/\s/.test(trimmed)) {
    throw new Error('Google Meet URL cannot contain spaces.');
  }
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (_err) {
    throw new Error('Enter a valid Google Meet URL (for example, https://meet.google.com/abc-defg-hij).');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Google Meet URL must start with https:// or http://.');
  }
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    throw new Error('Enter a valid Google Meet URL (for example, https://meet.google.com/abc-defg-hij).');
  }
  const normalized = parsed.toString();
  if (normalized.length > 500) {
    throw new Error('Google Meet URL must be 500 characters or fewer.');
  }
  return normalized;
}

function buildParticipantRoster(rawSelectedIds, directoryMembers, session) {
  const memberMap = new Map();
  (directoryMembers || []).forEach((m) => {
    if (m && m.uid) memberMap.set(m.uid, m);
  });
  if (session && session.uid) {
    const existingMember = memberMap.get(session.uid);
    memberMap.set(session.uid, {
      uid: session.uid,
      employeeId:
        clampString(session.employeeId, 32).toUpperCase() ||
        (existingMember && clampString(existingMember.employeeId, 32).toUpperCase()) ||
        '',
      name: clampString(session.name, 100) || (existingMember && clampString(existingMember.name, 100)) || 'Team Member',
      role: normalizeRoleValue(session.role, (existingMember && existingMember.role) || 'employee'),
      designation:
        typeof session.designation === 'string' && session.designation.trim() !== ''
          ? clampString(session.designation, 80)
          : session.designation === ''
            ? ''
            : clampString(existingMember && existingMember.designation, 80) || ''
    });
  }

  const uniqueIds = [];
  const seen = new Set();
  const pushId = (uid) => {
    const clean = clampString(uid, 128);
    if (clean && ID_PATTERN.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      uniqueIds.push(clean);
    }
  };

  if (session && session.uid) pushId(session.uid);
  (Array.isArray(rawSelectedIds) ? rawSelectedIds : []).forEach(pushId);

  const limitedIds = uniqueIds.slice(0, 50);
  const participantNames = limitedIds.map((uid) => {
    const m = memberMap.get(uid);
    const mName = m ? clampString(m.name, 100) : '';
    const selfName = session && session.uid === uid ? clampString(session.name, 100) : '';
    return selfName || mName || 'Participant';
  });
  const participantEmployeeIds = limitedIds.map((uid) => {
    const m = memberMap.get(uid);
    return clampString(m && m.employeeId, 32).toUpperCase() || '';
  });
  const participantEntries = limitedIds.map((uid, idx) => {
    const m = memberMap.get(uid);
    return {
      uid,
      employeeId: participantEmployeeIds[idx] || '',
      name: participantNames[idx],
      role: normalizeRoleValue(m && m.role, 'employee'),
      designation: clampString(m && m.designation, 80) || ''
    };
  });

  return { participantIds: limitedIds, participantNames, participantEmployeeIds, participantEntries };
}

async function enrichRosterEmployeeIds(roster, isAdminCaller) {
  if (!roster || !Array.isArray(roster.participantEntries)) return roster;
  if (isAdminCaller) {
    const missing = roster.participantEntries.filter((p) => !p.employeeId && p.uid);
    if (missing.length > 0) {
      const snaps = await Promise.allSettled(
        missing.map((p) => getDoc(doc(db, 'users', p.uid)))
      );
      snaps.forEach((res, idx) => {
        if (res.status === 'fulfilled' && res.value && res.value.exists()) {
          const uData = res.value.data() || {};
          const empId = clampString(uData.employeeId, 32).toUpperCase();
          if (empId) {
            missing[idx].employeeId = empId;
          }
        }
      });
    }
  }
  roster.participantEmployeeIds = roster.participantEntries.map((p) => p.employeeId || '');
  return roster;
}

export async function createMeeting(payload, directoryMembers, session) {
  await auth.authStateReady();
  const currentUser = auth.currentUser;
  const actorUid = (currentUser && currentUser.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  const userPath = `users/${actorUid}`;
  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, userPath, 'createMeeting');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (${userPath}) was not found in Firestore.`);
  }
  const rawUser = userSnap.data() || {};
  const userStatus = typeof rawUser.status === 'string' ? rawUser.status : '';
  if (userStatus && !['Active', 'active', 'ACTIVE'].includes(userStatus)) {
    throw new Error(
      `Your account status is "${userStatus}" — Firestore rules require an Active account to create meetings.`
    );
  }
  const exactActorRole = parseAllowedRole(rawUser.role);
  if (!exactActorRole || !isManagerRole(exactActorRole)) {
    throw new Error(
      'Only Admin or Team Leader accounts have permission to create meetings.'
    );
  }

  const actorSession = {
    ...(session || {}),
    uid: actorUid,
    employeeId:
      clampString(rawUser.employeeId, 32).toUpperCase() ||
      clampString(session && session.employeeId, 32).toUpperCase() ||
      '',
    name:
      typeof rawUser.name === 'string' && rawUser.name.length >= 1 && rawUser.name.length <= 100
        ? rawUser.name
        : clampString(session && session.name, 100) || 'Team Member',
    role: exactActorRole,
    designation:
      typeof rawUser.designation === 'string'
        ? rawUser.designation.slice(0, 80)
        : ''
  };

  const title = clampString(payload && payload.title, 160);
  const agenda = clampString(payload && payload.agenda, 2000);
  const meetingDate = clampString(payload && payload.meetingDate, 10);
  const startTime = clampString(payload && payload.startTime, 5);
  const meetingType = payload && payload.meetingType === 'In-person' ? 'In-person' : 'Online';
  const meetUrl = meetingType === 'In-person' ? '' : normalizeMeetUrl(payload && payload.meetUrl);

  if (!title) {
    throw new Error('Meeting title is required.');
  }
  if (!DATE_PATTERN.test(meetingDate)) {
    throw new Error('Please choose a valid meeting date.');
  }
  if (!TIME_PATTERN.test(startTime)) {
    throw new Error('Please choose a valid start time.');
  }

  const roster = buildParticipantRoster(
    payload && payload.participantIds,
    directoryMembers,
    actorSession
  );
  await enrichRosterEmployeeIds(roster, isManagerRole(exactActorRole));
  const { participantIds, participantNames, participantEmployeeIds, participantEntries } = roster;

  const meetingCode = generateUniqueMeetingCode();
  const meetingRef = doc(collection(meetingsDb, 'meetings'));
  const meetingPayload = {
    meetingCode,
    title,
    agenda,
    meetingDate,
    startTime,
    meetingType,
    meetUrl,
    status: 'Upcoming',
    createdBy: actorUid,
    createdByName:
      typeof rawUser.name === 'string' && rawUser.name.length >= 1 && rawUser.name.length <= 100
        ? rawUser.name
        : clampString(actorSession.name, 100) || participantNames[0] || 'Team Member',
    participantIds,
    participantNames,
    participantEmployeeIds,
    activeParticipantIds: [],
    startedAt: '',
    endedAt: '',
    isRecording: false,
    recordingStartedBy: '',
    recordingStartedByName: '',
    recordingConsentMessage: '',
    momStatus: 'none',
    momError: '',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  try {
    await setDoc(meetingRef, meetingPayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `meetings/${meetingRef.id}`, 'createMeeting', {
      userRole: exactActorRole,
      userStatus: userStatus || 'Active',
      existingStatus: meetingPayload.status,
      affectedKeys: Object.keys(meetingPayload)
    });
  }

  try {
    for (let i = 0; i < participantEntries.length; i += 10) {
      const batch = writeBatch(meetingsDb);
      participantEntries.slice(i, i + 10).forEach((p) => {
        batch.set(doc(meetingsDb, 'meetings', meetingRef.id, 'participants', p.uid), {
          uid: p.uid,
          employeeId: p.employeeId || '',
          name: p.name,
          role: p.role,
          designation: p.designation,
          inRoom: false,
          hasJoined: false,
          joinedAt: '',
          leftAt: '',
          updatedAt: serverTimestamp()
        });
      });
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `meetings/${meetingRef.id}/participants`, 'createMeeting');
  }

  const invitedRecipients = participantIds.filter((uid) => uid && uid !== actorUid);
  const notifiedCount = await sendMeetingInvitationNotifications({
    recipientIds: invitedRecipients,
    meetingTitle: title,
    meetingDate,
    startTime,
    actorUid,
    actorName: meetingPayload.createdByName
  });

  return { id: meetingRef.id, meetingCode, meetUrl, notifiedCount };
}

async function sendMeetingInvitationNotifications({
  recipientIds,
  meetingTitle,
  meetingDate,
  startTime,
  actorUid,
  actorName
}) {
  const uniqueRecipients = Array.from(
    new Set(
      (Array.isArray(recipientIds) ? recipientIds : [])
        .map((uid) => clampString(uid, 128))
        .filter((uid) => uid && ID_PATTERN.test(uid) && uid !== actorUid)
    )
  );
  if (uniqueRecipients.length === 0 || !actorUid || !ID_PATTERN.test(actorUid)) {
    return 0;
  }

  const safeActor = clampString(actorName, 60) || 'Organizer';
  const safeTitle = clampString(`Meeting Invitation: ${meetingTitle || 'Team Meeting'}`, 120);
  const whenPart = meetingDate && startTime ? ` on ${meetingDate} at ${startTime}` : '';
  const safeMessage = clampString(
    `${safeActor} invited you to "${clampString(meetingTitle, 100) || 'Meeting'}"${whenPart}. Open Meet to join.`,
    500
  );

  const results = await Promise.allSettled(
    uniqueRecipients.map((recipientId) =>
      addDoc(collection(db, 'notifications'), {
        recipientId,
        taskId: '',
        title: safeTitle,
        message: safeMessage,
        type: 'task_assigned',
        read: false,
        actorId: actorUid,
        createdAt: serverTimestamp()
      })
    )
  );

  let sentCount = 0;
  results.forEach((res, idx) => {
    if (res.status === 'fulfilled') {
      sentCount += 1;
    } else {
      console.warn(`[TaskFlow] Could not create meeting notification for ${uniqueRecipients[idx]}:`, res.reason);
    }
  });
  return sentCount;
}

const REQUIRED_MEETING_FIELDS = [
  'meetingCode',
  'title',
  'agenda',
  'meetingDate',
  'startTime',
  'meetingType',
  'meetUrl',
  'status',
  'createdBy',
  'createdByName',
  'participantIds',
  'participantNames',
  'participantEmployeeIds',
  'activeParticipantIds',
  'startedAt',
  'endedAt',
  'isRecording',
  'recordingStartedBy',
  'recordingStartedByName',
  'recordingConsentMessage',
  'momStatus',
  'momError',
  'createdAt',
  'updatedAt'
];

const OPTIONAL_MEETING_FIELDS = [];
const ALLOWED_MEETING_FIELDS = [...REQUIRED_MEETING_FIELDS, ...OPTIONAL_MEETING_FIELDS];

function isFirestoreTimestampValue(val) {
  return Boolean(val && typeof val === 'object' && typeof val.toDate === 'function');
}

function inspectMeetingDocCompatibility(raw, meetingId) {
  const issues = [];
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Meeting document meetings/${meetingId} has invalid data.`);
  }

  const missingKeys = REQUIRED_MEETING_FIELDS.filter((k) => !(k in raw));
  if (missingKeys.length > 0) {
    issues.push(`missing required field(s): ${missingKeys.join(', ')}`);
  }

  const extraKeys = Object.keys(raw).filter((k) => !ALLOWED_MEETING_FIELDS.includes(k));
  if (extraKeys.length > 0) {
    issues.push(`unexpected field(s): ${extraKeys.join(', ')}`);
  }

  if (typeof raw.meetingCode !== 'string' || !ID_PATTERN.test(raw.meetingCode) || raw.meetingCode.length > 32) {
    issues.push('invalid meetingCode');
  }
  if (typeof raw.title !== 'string' || raw.title.length < 1 || raw.title.length > 160) {
    issues.push('invalid title');
  }
  if (typeof raw.agenda !== 'string' || raw.agenda.length > 2000) {
    issues.push('invalid agenda');
  }
  if (typeof raw.meetingDate !== 'string' || !DATE_PATTERN.test(raw.meetingDate)) {
    issues.push('invalid meetingDate');
  }
  if (typeof raw.startTime !== 'string' || !TIME_PATTERN.test(raw.startTime)) {
    issues.push('invalid startTime');
  }
  if (raw.meetingType !== 'Online' && raw.meetingType !== 'In-person') {
    issues.push('invalid meetingType');
  }
  if (typeof raw.meetUrl !== 'string' || raw.meetUrl.length > 500 || (raw.meetUrl !== '' && !/^https?:\/\/.+/.test(raw.meetUrl))) {
    issues.push('invalid meetUrl');
  }
  if (raw.status !== 'Upcoming' && raw.status !== 'Ongoing' && raw.status !== 'Completed') {
    issues.push(`invalid status (${String(raw.status)})`);
  }
  if (typeof raw.createdBy !== 'string' || !ID_PATTERN.test(raw.createdBy) || raw.createdBy.length > 128) {
    issues.push('invalid createdBy');
  }
  if (typeof raw.createdByName !== 'string' || raw.createdByName.length < 1 || raw.createdByName.length > 100) {
    issues.push('invalid createdByName');
  }
  if (
    !Array.isArray(raw.participantIds) ||
    raw.participantIds.length < 1 ||
    raw.participantIds.length > 50 ||
    raw.participantIds.some((uid) => typeof uid !== 'string' || !ID_PATTERN.test(uid)) ||
    !raw.participantIds.includes(raw.createdBy)
  ) {
    issues.push('invalid participantIds');
  }
  if (
    !Array.isArray(raw.participantNames) ||
    raw.participantNames.length < 1 ||
    raw.participantNames.length > 50 ||
    raw.participantNames.some((name) => typeof name !== 'string') ||
    (Array.isArray(raw.participantIds) && raw.participantNames.length !== raw.participantIds.length)
  ) {
    issues.push('invalid participantNames');
  }
  if (
    !Array.isArray(raw.participantEmployeeIds) ||
    raw.participantEmployeeIds.length < 1 ||
    raw.participantEmployeeIds.length > 50 ||
    raw.participantEmployeeIds.some((empId) => typeof empId !== 'string') ||
    (Array.isArray(raw.participantIds) && raw.participantEmployeeIds.length !== raw.participantIds.length)
  ) {
    issues.push('invalid or missing participantEmployeeIds');
  }
  if (
    !Array.isArray(raw.activeParticipantIds) ||
    raw.activeParticipantIds.length > 50 ||
    raw.activeParticipantIds.some((uid) => typeof uid !== 'string' || !ID_PATTERN.test(uid))
  ) {
    issues.push('invalid activeParticipantIds');
  }
  if (typeof raw.startedAt !== 'string' || raw.startedAt.length > 40) {
    issues.push('startedAt must be a string (<= 40 chars)');
  }
  if (
    !isFirestoreTimestampValue(raw.endedAt) &&
    (typeof raw.endedAt !== 'string' || raw.endedAt.length > 40)
  ) {
    issues.push('endedAt must be a string (<= 40 chars) or a Firestore Timestamp');
  }
  if (typeof raw.isRecording !== 'boolean') {
    issues.push('invalid isRecording');
  }
  if (
    typeof raw.recordingStartedBy !== 'string' ||
    raw.recordingStartedBy.length > 128 ||
    (raw.recordingStartedBy !== '' && !ID_PATTERN.test(raw.recordingStartedBy))
  ) {
    issues.push('invalid recordingStartedBy');
  }
  if (typeof raw.recordingStartedByName !== 'string' || raw.recordingStartedByName.length > 100) {
    issues.push('invalid recordingStartedByName');
  }
  if (typeof raw.recordingConsentMessage !== 'string' || raw.recordingConsentMessage.length > 300) {
    issues.push('invalid recordingConsentMessage');
  }
  if (!['none', 'generating', 'generated', 'unavailable', 'error'].includes(raw.momStatus)) {
    issues.push(`invalid momStatus (${String(raw.momStatus)})`);
  }
  if (typeof raw.momError !== 'string' || raw.momError.length > 500) {
    issues.push('invalid momError');
  }
  if (!isFirestoreTimestampValue(raw.createdAt)) {
    issues.push('createdAt must be a Firestore Timestamp');
  }
  if (!isFirestoreTimestampValue(raw.updatedAt)) {
    issues.push('updatedAt must be a Firestore Timestamp');
  }

  if (issues.length > 0) {
    throw new Error(
      `Meeting document meetings/${meetingId} does not match Firestore schema rules (${issues.join('; ')}).`
    );
  }
}

export async function updateMeeting(meetingId, payload, directoryMembers, session) {
  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  const meetingPath = `meetings/${meetingId}`;
  const participantsPath = `meetings/${meetingId}/participants`;
  let existingSnap;
  try {
    existingSnap = await getDoc(doc(meetingsDb, 'meetings', meetingId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, meetingPath, 'updateMeeting');
  }
  if (!existingSnap.exists()) {
    throw new Error('Meeting not found.');
  }
  const existingRaw = existingSnap.data() || {};
  const existing = mapMeetingDoc(existingSnap);

  if (existing.status === 'Completed' || existingRaw.status === 'Completed') {
    throw new Error('Completed meetings cannot be edited.');
  }
  if (existingRaw.createdBy !== actorUid) {
    throw new Error('Only the meeting organizer can edit this meeting.');
  }
  inspectMeetingDocCompatibility(existingRaw, meetingId);

  const title = clampString(payload && payload.title, 160);
  const agenda = clampString(payload && payload.agenda, 2000);
  const meetingDate = clampString(payload && payload.meetingDate, 10);
  const startTime = clampString(payload && payload.startTime, 5);
  const meetingType = payload && payload.meetingType === 'In-person' ? 'In-person' : 'Online';
  const meetUrl = meetingType === 'In-person' ? '' : normalizeMeetUrl(payload && payload.meetUrl);

  if (!title || !DATE_PATTERN.test(meetingDate) || !TIME_PATTERN.test(startTime)) {
    throw new Error('Please fill in Meeting Title, Date, and Start Time.');
  }

  // Ensure original creator stays in participantIds (required by Firestore invariant)
  const creatorIdx = (existing.participantIds || []).indexOf(existing.createdBy);
  const existingCreatorEmpId =
    creatorIdx >= 0 && Array.isArray(existing.participantEmployeeIds)
      ? existing.participantEmployeeIds[creatorIdx] || ''
      : '';
  const creatorMember = {
    uid: existing.createdBy,
    employeeId: existingCreatorEmpId,
    name: existing.createdByName || 'Organizer',
    role: 'employee',
    designation: ''
  };
  const mergedDirectory = [creatorMember, ...(directoryMembers || [])];
  const roster = buildParticipantRoster(
    [existing.createdBy, ...(Array.isArray(payload.participantIds) ? payload.participantIds : [])],
    mergedDirectory,
    session
  );
  await enrichRosterEmployeeIds(roster, isManagerRole(session && session.role));

  try {
    await updateDoc(doc(meetingsDb, 'meetings', meetingId), {
      title,
      agenda,
      meetingDate,
      startTime,
      meetingType,
      meetUrl,
      participantIds: roster.participantIds,
      participantNames: roster.participantNames,
      participantEmployeeIds: roster.participantEmployeeIds,
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, meetingPath, 'updateMeeting');
  }

  let existingPartsSnap;
  try {
    existingPartsSnap = await getDocs(collection(meetingsDb, 'meetings', meetingId, 'participants'));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, participantsPath, 'updateMeeting');
  }

  const existingIds = new Set(existingPartsSnap.docs.map((d) => d.id));
  const nextIds = new Set(roster.participantIds);

  const toCreate = roster.participantEntries.filter((p) => !existingIds.has(p.uid));
  try {
    for (let i = 0; i < toCreate.length; i += 10) {
      const createBatch = writeBatch(meetingsDb);
      toCreate.slice(i, i + 10).forEach((p) => {
        createBatch.set(doc(meetingsDb, 'meetings', meetingId, 'participants', p.uid), {
          uid: p.uid,
          employeeId: p.employeeId || '',
          name: p.name,
          role: p.role,
          designation: p.designation,
          inRoom: false,
          hasJoined: false,
          joinedAt: '',
          leftAt: '',
          updatedAt: serverTimestamp()
        });
      });
      await createBatch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, participantsPath, 'updateMeeting');
  }

  const toDelete = existingPartsSnap.docs.filter((d) => !nextIds.has(d.id));
  if (toDelete.length > 0) {
    try {
      const deleteBatch = writeBatch(meetingsDb);
      toDelete.forEach((d) => deleteBatch.delete(d.ref));
      await deleteBatch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, participantsPath, 'updateMeeting');
    }
  }

  if (toCreate.length > 0) {
    await sendMeetingInvitationNotifications({
      recipientIds: toCreate.map((p) => p.uid),
      meetingTitle: title,
      meetingDate,
      startTime,
      actorUid,
      actorName: (session && session.name) || existing.createdByName || 'Organizer'
    });
  }
}

export async function inviteEmployeesToMeeting(meetingId, invitedParticipantIds, directoryMembers, session) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    throw new Error('Invalid meeting identifier.');
  }

  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  const meetingPath = `meetings/${cleanMeetingId}`;
  const participantsPath = `meetings/${cleanMeetingId}/participants`;

  let existingSnap;
  try {
    existingSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, meetingPath, 'inviteEmployeesToMeeting');
  }
  if (!existingSnap.exists()) {
    throw new Error('Meeting not found.');
  }

  const existingRaw = existingSnap.data() || {};
  const existing = mapMeetingDoc(existingSnap);

  if (existing.status === 'Completed' || existingRaw.status === 'Completed') {
    throw new Error('Completed meetings cannot accept new invitations.');
  }
  if (existingRaw.createdBy !== actorUid) {
    throw new Error('Only the meeting organizer can invite employees.');
  }

  inspectMeetingDocCompatibility(existingRaw, cleanMeetingId);

  const fallbackMembers = (existing.participantIds || []).map((uid, idx) => ({
    uid,
    employeeId:
      (Array.isArray(existing.participantEmployeeIds) && existing.participantEmployeeIds[idx]) || '',
    name: (existing.participantNames && existing.participantNames[idx]) || 'Participant',
    role:
      uid === existing.createdBy && isManagerRole(session && session.role)
        ? normalizeRoleValue(session && session.role, 'employee')
        : 'employee',
    designation: ''
  }));
  const mergedDirectory = [...(directoryMembers || [])];
  fallbackMembers.forEach((fm) => {
    if (!mergedDirectory.some((m) => m && m.uid === fm.uid)) {
      mergedDirectory.push(fm);
    }
  });

  const roster = buildParticipantRoster(
    [existing.createdBy, ...(Array.isArray(invitedParticipantIds) ? invitedParticipantIds : [])],
    mergedDirectory,
    session
  );
  await enrichRosterEmployeeIds(roster, isManagerRole(session && session.role));

  try {
    await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId), {
      participantIds: roster.participantIds,
      participantNames: roster.participantNames,
      participantEmployeeIds: roster.participantEmployeeIds,
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, meetingPath, 'inviteEmployeesToMeeting');
  }

  let existingPartsSnap;
  try {
    existingPartsSnap = await getDocs(collection(meetingsDb, 'meetings', cleanMeetingId, 'participants'));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, participantsPath, 'inviteEmployeesToMeeting');
  }

  const existingIds = new Set(existingPartsSnap.docs.map((d) => d.id));
  const nextIds = new Set(roster.participantIds);

  const toCreate = roster.participantEntries.filter((p) => !existingIds.has(p.uid));
  try {
    for (let i = 0; i < toCreate.length; i += 10) {
      const createBatch = writeBatch(meetingsDb);
      toCreate.slice(i, i + 10).forEach((p) => {
        createBatch.set(doc(meetingsDb, 'meetings', cleanMeetingId, 'participants', p.uid), {
          uid: p.uid,
          employeeId: p.employeeId || '',
          name: p.name,
          role: p.role,
          designation: p.designation,
          inRoom: false,
          hasJoined: false,
          joinedAt: '',
          leftAt: '',
          updatedAt: serverTimestamp()
        });
      });
      await createBatch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, participantsPath, 'inviteEmployeesToMeeting');
  }

  const toDelete = existingPartsSnap.docs.filter((d) => !nextIds.has(d.id));
  if (toDelete.length > 0) {
    try {
      const deleteBatch = writeBatch(meetingsDb);
      toDelete.forEach((d) => deleteBatch.delete(d.ref));
      await deleteBatch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, participantsPath, 'inviteEmployeesToMeeting');
    }
  }

  if (toCreate.length > 0) {
    await sendMeetingInvitationNotifications({
      recipientIds: toCreate.map((p) => p.uid),
      meetingTitle: existing.title,
      meetingDate: existing.meetingDate,
      startTime: existing.startTime,
      actorUid,
      actorName: (session && session.name) || existing.createdByName || 'Organizer'
    });
  }

  return {
    meetingId: cleanMeetingId,
    meetingTitle: existing.title,
    addedCount: toCreate.length,
    totalInvited: roster.participantIds.length
  };
}

function logMeetingApiLifecycle(fnName, meetingId, lifecycleMeta = {}, outcome = 'proceed') {
  const triggerEvent = (lifecycleMeta && lifecycleMeta.triggerEvent) || 'unspecified';
  const hasActiveRoom =
    lifecycleMeta && typeof lifecycleMeta.hasActiveRoom === 'boolean'
      ? lifecycleMeta.hasActiveRoom
      : null;
  const operationMode = (lifecycleMeta && lifecycleMeta.operationType) || 'explicit-user-action';
  console.info('[TaskFlow API Lifecycle]', {
    fnName,
    triggerEvent,
    hasActiveRoom,
    meetingId: meetingId || null,
    operationMode,
    outcome
  });
}

const inFlightLeaveMeetings = new Set();

function isExplicitRoomUserAction(lifecycleMeta, requireActiveRoom = true) {
  if (!lifecycleMeta || typeof lifecycleMeta !== 'object') return false;
  if (lifecycleMeta.isExplicitUserAction !== true) return false;
  if (lifecycleMeta.operationType !== 'explicit-user-action') return false;
  if (requireActiveRoom && lifecycleMeta.hasActiveRoom !== true) return false;
  if (!requireActiveRoom && lifecycleMeta.hasActiveRoom === false) return false;
  return true;
}

export async function joinMeetingRoom(meetingId, session, lifecycleMeta = {}) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    logMeetingApiLifecycle('joinMeetingRoom', meetingId, lifecycleMeta, 'blocked:invalid-meeting-id');
    throw new Error('Invalid meeting identifier.');
  }
  if (!isExplicitRoomUserAction(lifecycleMeta, true)) {
    logMeetingApiLifecycle('joinMeetingRoom', cleanMeetingId, lifecycleMeta, 'blocked:requires-explicit-user-action');
    return { skipped: true };
  }
  logMeetingApiLifecycle('joinMeetingRoom', cleanMeetingId, lifecycleMeta, 'proceed');

  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  const nowIso = new Date().toISOString();
  const meetingPath = `meetings/${cleanMeetingId}`;
  const participantPath = `meetings/${meetingId}/participants/${actorUid}`;
  const userPath = `users/${actorUid}`;

  let existingSnap;
  try {
    existingSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', meetingId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, meetingPath, 'joinMeetingRoom');
  }
  if (!existingSnap.exists()) {
    throw new Error('Meeting not found.');
  }

  const existingRaw = existingSnap.data() || {};
  const existing = mapMeetingDoc(existingSnap);

  if (existing.status === 'Completed' || existingRaw.status === 'Completed') {
    throw new Error('This meeting has already been completed.');
  }

  const rawParticipantIds = Array.isArray(existingRaw.participantIds) ? existingRaw.participantIds : [];
  if (!rawParticipantIds.includes(actorUid)) {
    throw new Error(
      'You are not listed as an invited participant for this meeting. Ask the meeting organizer or an Admin to add you before joining.'
    );
  }

  inspectMeetingDocCompatibility(existingRaw, meetingId);

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, userPath, 'joinMeetingRoom');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (${userPath}) was not found in Firestore.`);
  }
  const rawUser = userSnap.data() || {};
  if (rawUser.status && !['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    throw new Error(
      `Your account status is "${String(rawUser.status)}" — Firestore rules require an Active account.`
    );
  }

  const partRef = doc(meetingsDb, 'meetings', meetingId, 'participants', actorUid);
  let partSnap;
  try {
    partSnap = await fetchDocFresh(partRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, participantPath, 'joinMeetingRoom');
  }

  // Match Firestore rule identity invariants exactly (role in ['admin', 'employee', 'intern'], exact userDoc name & designation)
  const exactRole = normalizeRoleValue(rawUser.role, 'employee');
  const exactEmployeeId = clampString(rawUser.employeeId, 32).toUpperCase();
  const exactName =
    typeof rawUser.name === 'string' && rawUser.name.length >= 1 && rawUser.name.length <= 100
      ? rawUser.name
      : clampString(session && session.name, 100) || 'Participant';
  const exactDesignation =
    typeof rawUser.designation === 'string'
      ? rawUser.designation.slice(0, 80)
      : clampString(session && session.designation, 80) || '';

  const rawActiveIds = Array.isArray(existingRaw.activeParticipantIds)
    ? existingRaw.activeParticipantIds
    : [];
  const nextActive = Array.from(
    new Set(rawActiveIds.includes(actorUid) ? rawActiveIds : [...rawActiveIds, actorUid])
  );

  // Preserve raw Firestore startedAt value when non-empty to satisfy rule equality check
  const rawStartedAt = existingRaw.startedAt;
  const nextStartedAt =
    rawStartedAt === undefined || rawStartedAt === null || rawStartedAt === ''
      ? nowIso
      : rawStartedAt;

  const msgRef = doc(collection(meetingsDb, 'meetings', meetingId, 'messages'));
  const messagePath = `meetings/${meetingId}/messages/${msgRef.id}`;
  const partAction = partSnap.exists() ? 'update' : 'create';

  try {
    const batch = writeBatch(meetingsDb);
    batch.update(doc(meetingsDb, 'meetings', meetingId), {
      activeParticipantIds: nextActive,
      status: 'Ongoing',
      startedAt: nextStartedAt,
      updatedAt: serverTimestamp()
    });

    if (partSnap.exists()) {
      batch.update(partRef, {
        inRoom: true,
        hasJoined: true,
        joinedAt: nowIso,
        leftAt: '',
        updatedAt: serverTimestamp()
      });
    } else {
      batch.set(partRef, {
        uid: actorUid,
        employeeId: exactEmployeeId,
        name: exactName,
        role: exactRole,
        designation: exactDesignation,
        inRoom: true,
        hasJoined: true,
        joinedAt: nowIso,
        leftAt: '',
        updatedAt: serverTimestamp()
      });
    }

    batch.set(msgRef, {
      meetingId,
      senderId: actorUid,
      senderName: exactName,
      senderRole: exactRole,
      kind: 'system',
      text: `${clampString(exactName, 80) || 'Participant'} joined the meeting room.`,
      createdAt: serverTimestamp()
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(
      err,
      OperationType.WRITE,
      `${meetingPath} [meeting:update, participant:${partAction} (${participantPath}), message:create (${messagePath})]`,
      'joinMeetingRoom',
      {
        userStatus: rawUser.status || null,
        userRole: rawUser.role || null,
        inParticipantIds: rawParticipantIds.includes(actorUid),
        wasInActiveIds: rawActiveIds.includes(actorUid),
        existingStatus: existingRaw.status || null
      }
    );
  }
}

function isParticipantDocStale(
  partDoc,
  nowMs = Date.now(),
  ttlMs = MEETING_STALE_TTL_MS,
  treatLeftAsStale = true
) {
  if (!partDoc) return false;
  if (treatLeftAsStale && !partDoc.inRoom) return true;
  const updatedMs = partDoc.updatedAt ? Date.parse(partDoc.updatedAt) : NaN;
  const joinedMs = partDoc.joinedAt ? Date.parse(partDoc.joinedAt) : NaN;
  const leftMs = partDoc.leftAt ? Date.parse(partDoc.leftAt) : NaN;
  const latestMs = Math.max(
    Number.isFinite(updatedMs) ? updatedMs : 0,
    Number.isFinite(joinedMs) ? joinedMs : 0,
    Number.isFinite(leftMs) ? leftMs : 0
  );
  if (!latestMs) return false;
  return nowMs - latestMs > ttlMs;
}

export async function inspectLeaveImpact(meetingId, session) {
  const cleanMeetingId = clampString(meetingId, 128);
  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!ID_PATTERN.test(cleanMeetingId) || !actorUid) {
    return { activeOtherCount: 0, staleOtherUids: [], unjoinedInvitedNames: [], isLastActive: true };
  }

  const [meetingSnap, partsSnap] = await Promise.all([
    fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId)),
    getDocs(collection(meetingsDb, 'meetings', cleanMeetingId, 'participants'))
  ]);

  if (!meetingSnap.exists()) {
    return { activeOtherCount: 0, staleOtherUids: [], unjoinedInvitedNames: [], isLastActive: true };
  }

  const meeting = mapMeetingDoc(meetingSnap);
  const partMap = new Map();
  partsSnap.docs.forEach((d) => {
    const mapped = mapMeetingParticipantDoc(d);
    partMap.set(mapped.uid, mapped);
  });

  const nowMs = Date.now();
  const otherActiveIds = (meeting.activeParticipantIds || []).filter((uid) => uid !== actorUid);
  const activeOtherUids = [];
  const staleOtherUids = [];
  otherActiveIds.forEach((uid) => {
    const p = partMap.get(uid);
    if (isParticipantDocStale(p, nowMs, MEETING_STALE_TTL_MS, true)) {
      staleOtherUids.push(uid);
    } else {
      activeOtherUids.push(uid);
    }
  });

  const unjoinedInvitedNames = [];
  (meeting.participantIds || []).forEach((uid, idx) => {
    if (uid === actorUid) return;
    const p = partMap.get(uid);
    if (!p || !p.hasJoined) {
      unjoinedInvitedNames.push((meeting.participantNames && meeting.participantNames[idx]) || (p && p.name) || 'Participant');
    }
  });

  return {
    activeOtherCount: otherActiveIds.length,
    staleOtherUids,
    unjoinedInvitedNames,
    isLastActive: otherActiveIds.length === 0
  };
}

export async function leaveMeetingRoom(meetingId, session, lifecycleMeta = {}) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    logMeetingApiLifecycle('leaveMeetingRoom', meetingId, lifecycleMeta, 'blocked:invalid-meeting-id');
    return { autoCompleted: false, alreadyCompleted: false, skipped: true };
  }
  if (!isExplicitRoomUserAction(lifecycleMeta, true)) {
    logMeetingApiLifecycle(
      'leaveMeetingRoom',
      cleanMeetingId,
      lifecycleMeta,
      'blocked:requires-explicit-user-action-and-active-room'
    );
    return { autoCompleted: false, alreadyCompleted: false, skipped: true };
  }
  if (inFlightLeaveMeetings.has(cleanMeetingId)) {
    logMeetingApiLifecycle('leaveMeetingRoom', cleanMeetingId, lifecycleMeta, 'blocked:duplicate-leave-in-flight');
    return { autoCompleted: false, alreadyCompleted: false, skipped: true };
  }
  logMeetingApiLifecycle('leaveMeetingRoom', cleanMeetingId, lifecycleMeta, 'proceed');

  inFlightLeaveMeetings.add(cleanMeetingId);
  try {
    await auth.authStateReady();
    const actorUid = (auth.currentUser && auth.currentUser.uid) || '';
    if (!actorUid) {
      throw new Error('Authentication required. Please sign in again.');
    }
    if (session && session.uid && session.uid !== actorUid) {
      throw new Error('Your active Firebase Auth session changed. Please refresh and sign in again.');
    }

    const nowIso = new Date().toISOString();
    const meetingPath = `meetings/${cleanMeetingId}`;
    const messagesPath = `meetings/${cleanMeetingId}/messages`;
    const participantPath = `meetings/${cleanMeetingId}/participants/${actorUid}`;
    const userPath = `users/${actorUid}`;

    let existingSnap;
    try {
      existingSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId));
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, meetingPath, 'leaveMeetingRoom');
    }
    if (!existingSnap.exists()) {
      throw new Error('Meeting not found.');
    }

    const existingRaw = existingSnap.data() || {};
    const existing = mapMeetingDoc(existingSnap);

    if (existing.status === 'Completed' || existingRaw.status === 'Completed') {
      return { autoCompleted: false, alreadyCompleted: true };
    }

    const rawParticipantIds = Array.isArray(existingRaw.participantIds) ? existingRaw.participantIds : [];
    const rawActiveIds = Array.isArray(existingRaw.activeParticipantIds)
      ? existingRaw.activeParticipantIds
      : [];

    if (!rawParticipantIds.includes(actorUid) || !rawActiveIds.includes(actorUid)) {
      logMeetingApiLifecycle('leaveMeetingRoom', cleanMeetingId, lifecycleMeta, 'blocked:user-not-in-active-participants');
      return { autoCompleted: false, alreadyCompleted: false, notActiveInRoom: true };
    }

    inspectMeetingDocCompatibility(existingRaw, cleanMeetingId);

    let userSnap;
    try {
      userSnap = await fetchUserDocFresh(actorUid);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, userPath, 'leaveMeetingRoom');
    }
    if (!userSnap.exists()) {
      throw new Error(`Your user profile (${userPath}) was not found in Firestore.`);
    }
    const rawUser = userSnap.data() || {};
    if (!['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
      throw new Error(
        `Your account status is "${String(rawUser.status || 'missing')}" — Firestore rules require status == "Active".`
      );
    }

    const exactRole = normalizeRoleValue(rawUser.role, 'employee');
    const exactName =
      typeof rawUser.name === 'string' && rawUser.name.length >= 1 && rawUser.name.length <= 100
        ? rawUser.name
        : clampString(session && session.name, 100) || 'Participant';

    const nextActive = rawActiveIds.filter((uid) => uid !== actorUid);

    let partMap = new Map();
    let selfPartSnap = null;
    try {
      if (nextActive.length > 0) {
        const partsSnap = await getDocs(collection(meetingsDb, 'meetings', cleanMeetingId, 'participants'));
        partsSnap.docs.forEach((d) => {
          const mapped = mapMeetingParticipantDoc(d);
          partMap.set(mapped.uid, mapped);
        });
      } else {
        selfPartSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId, 'participants', actorUid));
        if (selfPartSnap.exists()) {
          const mapped = mapMeetingParticipantDoc(selfPartSnap);
          partMap.set(mapped.uid, mapped);
        }
      }
    } catch (_partsErr) {
      partMap = new Map();
    }

    const selfPartDoc = partMap.get(actorUid) || null;
    const nowMs = Date.now();
    const nonStaleRemaining = nextActive.filter(
      (uid) => !isParticipantDocStale(partMap.get(uid), nowMs, MEETING_STALE_TTL_MS, true)
    );
    const keepOngoingExternal = Boolean(lifecycleMeta && lifecycleMeta.keepOngoingIfExternalActive);

    // Under currently published Firestore rules, activeParticipantIds cannot be emptied while status remains 'Ongoing'.
    // When keeping the meeting Ongoing for external Google Meet attendees, stop any active recording owned by the user,
    // mark their participant doc inRoom: false, and leave the meeting document in Ongoing status without an invalid write.
    if (keepOngoingExternal && nextActive.length === 0) {
      if (selfPartDoc && !selfPartDoc.inRoom) {
        return {
          autoCompleted: false,
          alreadyCompleted: false,
          keptOngoingForExternal: true,
          alreadySteppedOut: true
        };
      }

      if (existingRaw.isRecording === true && existingRaw.recordingStartedBy === actorUid) {
        try {
          await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId), {
            isRecording: false,
            recordingStartedBy: '',
            recordingStartedByName: '',
            recordingConsentMessage: '',
            updatedAt: serverTimestamp()
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, meetingPath, 'leaveMeetingRoom', {
            mode: 'stop-recording-before-external-step-out',
            existingStatus: existingRaw.status || null,
            existingIsRecording: existingRaw.isRecording,
            isRecordingStarter: existingRaw.recordingStartedBy === actorUid,
            affectedKeys: [
              'isRecording',
              'recordingStartedBy',
              'recordingStartedByName',
              'recordingConsentMessage',
              'updatedAt'
            ]
          });
        }
      }

      if (selfPartDoc && selfPartDoc.inRoom) {
        try {
          await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId, 'participants', actorUid), {
            inRoom: false,
            leftAt: nowIso,
            updatedAt: serverTimestamp()
          });
        } catch (presenceErr) {
          console.warn(`[TaskFlow] Non-fatal: could not update participant presence at ${participantPath}:`, presenceErr);
        }
      }

      try {
        await addDoc(collection(meetingsDb, 'meetings', cleanMeetingId, 'messages'), {
          meetingId: cleanMeetingId,
          senderId: actorUid,
          senderName: exactName,
          senderRole: exactRole,
          kind: 'system',
          text: `${clampString(exactName, 80) || 'Participant'} stepped out (other attendees still in Google Meet).`,
          createdAt: serverTimestamp()
        });
      } catch (msgErr) {
        console.warn(`[TaskFlow] Non-fatal: could not post leave-meeting message at ${messagesPath}:`, msgErr);
      }

      return { autoCompleted: false, alreadyCompleted: false, keptOngoingForExternal: true };
    }

    const isLastActiveParticipant = nextActive.length === 0;
    const autoCompleted = !keepOngoingExternal && isLastActiveParticipant;
    const finalActiveIds = autoCompleted ? [] : nextActive;

    const updateActorPresence = async () => {
      if (!selfPartDoc || selfPartDoc.inRoom) {
        try {
          const partRef = doc(meetingsDb, 'meetings', cleanMeetingId, 'participants', actorUid);
          const snap = selfPartDoc ? { exists: () => true } : await fetchDocFresh(partRef);
          if (snap.exists()) {
            await updateDoc(partRef, {
              inRoom: false,
              leftAt: nowIso,
              updatedAt: serverTimestamp()
            });
          }
        } catch (presenceErr) {
          console.warn(`[TaskFlow] Non-fatal: could not update participant presence at ${participantPath}:`, presenceErr);
        }
      }
    };

    // When completing the meeting, update participant presence BEFORE setting status = 'Completed'
    // because rules forbid participant updates after the parent meeting is marked Completed.
    if (autoCompleted) {
      await updateActorPresence();
      if (nextActive.length > 0 && existingRaw.createdBy === actorUid) {
        for (const staleUid of nextActive) {
          const staleDoc = partMap.get(staleUid);
          if (staleDoc && staleDoc.inRoom) {
            try {
              await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId, 'participants', staleUid), {
                inRoom: false,
                leftAt: nowIso,
                updatedAt: serverTimestamp()
              });
            } catch (_err) {
              // Non-fatal
            }
          }
        }
      }
    }

    // Build minimal diff payload strictly matching published Action 3 / Action 5 rules
    const meetingUpdatePayload = {
      activeParticipantIds: finalActiveIds,
      updatedAt: serverTimestamp()
    };
    const needsRecordingReset =
      existingRaw.isRecording !== false ||
      (typeof existingRaw.recordingStartedBy === 'string' && existingRaw.recordingStartedBy !== '') ||
      (typeof existingRaw.recordingStartedByName === 'string' && existingRaw.recordingStartedByName !== '') ||
      (typeof existingRaw.recordingConsentMessage === 'string' && existingRaw.recordingConsentMessage !== '');

    if (autoCompleted) {
      meetingUpdatePayload.status = 'Completed';
      meetingUpdatePayload.endedAt = serverTimestamp();
      meetingUpdatePayload.isRecording = false;
      meetingUpdatePayload.recordingStartedBy = '';
      meetingUpdatePayload.recordingStartedByName = '';
      meetingUpdatePayload.recordingConsentMessage = '';
    } else {
      meetingUpdatePayload.status = 'Ongoing';
      if (existingRaw.recordingStartedBy === actorUid && needsRecordingReset) {
        meetingUpdatePayload.isRecording = false;
        meetingUpdatePayload.recordingStartedBy = '';
        meetingUpdatePayload.recordingStartedByName = '';
        meetingUpdatePayload.recordingConsentMessage = '';
      }
    }

    if (finalActiveIds.length !== rawActiveIds.length - 1) {
      throw new Error(
        `Cannot leave meeting cleanly while duplicate active participant entries exist in activeParticipantIds (found ${rawActiveIds.length} entries, ${finalActiveIds.length} remaining).`
      );
    }

    try {
      await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId), meetingUpdatePayload);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, meetingPath, 'leaveMeetingRoom', {
        userStatus: rawUser.status || null,
        userRole: rawUser.role || null,
        inParticipantIds: rawParticipantIds.includes(actorUid),
        inActiveParticipantIds: rawActiveIds.includes(actorUid),
        hasParticipantEmployeeIds: Array.isArray(existingRaw.participantEmployeeIds),
        existingStatus: existingRaw.status || null,
        existingIsRecording: existingRaw.isRecording,
        isRecordingStarter: existingRaw.recordingStartedBy === actorUid,
        keepOngoingExternal,
        rawActiveCount: rawActiveIds.length,
        nextActiveCount: nextActive.length,
        nonStaleRemainingCount: nonStaleRemaining.length,
        autoCompleted,
        endedAtMode: autoCompleted ? 'serverTimestamp' : 'unchanged',
        affectedKeys: Object.keys(meetingUpdatePayload)
      });
    }

    if (!autoCompleted) {
      await updateActorPresence();
      try {
        await addDoc(collection(meetingsDb, 'meetings', cleanMeetingId, 'messages'), {
          meetingId: cleanMeetingId,
          senderId: actorUid,
          senderName: exactName,
          senderRole: exactRole,
          kind: 'system',
          text: `${clampString(exactName, 80) || 'Participant'} left the meeting.`,
          createdAt: serverTimestamp()
        });
      } catch (msgErr) {
        console.warn(`[TaskFlow] Non-fatal: could not post leave-meeting message at ${messagesPath}:`, msgErr);
      }
    }

    return { autoCompleted, alreadyCompleted: false };
  } finally {
    inFlightLeaveMeetings.delete(cleanMeetingId);
  }
}

export async function endMeetingRoom(meetingId, session, lifecycleMeta = {}) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    logMeetingApiLifecycle('endMeetingRoom', meetingId, lifecycleMeta, 'blocked:invalid-meeting-id');
    return { alreadyCompleted: false, skipped: true };
  }
  if (!isExplicitRoomUserAction(lifecycleMeta, true)) {
    logMeetingApiLifecycle('endMeetingRoom', cleanMeetingId, lifecycleMeta, 'blocked:requires-explicit-user-action');
    return { alreadyCompleted: false, skipped: true };
  }
  logMeetingApiLifecycle('endMeetingRoom', cleanMeetingId, lifecycleMeta, 'proceed');

  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  const nowIso = new Date().toISOString();
  const meetingPath = `meetings/${cleanMeetingId}`;
  const messagesPath = `meetings/${meetingId}/messages`;
  const participantsPath = `meetings/${meetingId}/participants`;
  const userPath = `users/${actorUid}`;

  let existingSnap;
  try {
    existingSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', meetingId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, meetingPath, 'endMeetingRoom');
  }
  if (!existingSnap.exists()) {
    throw new Error('Meeting not found.');
  }

  const existingRaw = existingSnap.data() || {};
  const existing = mapMeetingDoc(existingSnap);

  if (existing.status === 'Completed' || existingRaw.status === 'Completed') {
    return { alreadyCompleted: true };
  }

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, userPath, 'endMeetingRoom');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (${userPath}) was not found in Firestore.`);
  }
  const rawUser = userSnap.data() || {};
  if (rawUser.status && !['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    throw new Error(
      `Your account status is "${String(rawUser.status)}" — Firestore rules require an Active account.`
    );
  }

  const rawParticipantIds = Array.isArray(existingRaw.participantIds) ? existingRaw.participantIds : [];
  const rawActiveIds = Array.isArray(existingRaw.activeParticipantIds) ? existingRaw.activeParticipantIds : [];
  const isAdminUser = isAdminRole(rawUser.role);
  const isCreator = existingRaw.createdBy === actorUid;
  const isActiveInRoom = rawActiveIds.includes(actorUid);

  if (!isAdminUser && !isCreator && !isActiveInRoom) {
    throw new Error('Only the meeting organizer, an administrator, or an active participant can end this meeting.');
  }

  inspectMeetingDocCompatibility(existingRaw, meetingId);

  const exactRole = normalizeRoleValue(rawUser.role, 'employee');
  const exactName =
    typeof rawUser.name === 'string' && rawUser.name.length >= 1 && rawUser.name.length <= 100
      ? rawUser.name
      : clampString(session && session.name, 100) || 'Participant';

  // Required meeting completion update MUST run independently from optional messages and presence cleanup
  const updatePayload = {
    status: 'Completed',
    activeParticipantIds: [],
    endedAt: serverTimestamp(),
    isRecording: false,
    recordingStartedBy: '',
    recordingStartedByName: '',
    recordingConsentMessage: '',
    updatedAt: serverTimestamp()
  };

  try {
    await updateDoc(doc(meetingsDb, 'meetings', meetingId), updatePayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, meetingPath, 'endMeetingRoom', {
      userStatus: rawUser.status || null,
      userRole: rawUser.role || null,
      isCreator,
      inParticipantIds: rawParticipantIds.includes(actorUid),
      inActiveParticipantIds: isActiveInRoom,
      existingStatus: existingRaw.status || null,
      existingIsRecording: Boolean(existingRaw.isRecording),
      affectedKeys: Object.keys(updatePayload)
    });
  }

  // Optional participant presence cleanup (non-fatal; skipped if rules forbid post-completion presence writes)
  try {
    if (isCreator) {
      const partsSnap = await getDocs(collection(meetingsDb, 'meetings', meetingId, 'participants'));
      const batch = writeBatch(meetingsDb);
      let hasPresenceUpdates = false;
      partsSnap.docs.forEach((d) => {
        if (d.data().inRoom) {
          hasPresenceUpdates = true;
          batch.update(d.ref, {
            inRoom: false,
            leftAt: nowIso,
            updatedAt: serverTimestamp()
          });
        }
      });
      if (hasPresenceUpdates) {
        await batch.commit();
      }
    } else if (isActiveInRoom) {
      const selfPartRef = doc(meetingsDb, 'meetings', meetingId, 'participants', actorUid);
      const selfSnap = await fetchDocFresh(selfPartRef);
      if (selfSnap.exists() && selfSnap.data().inRoom) {
        await updateDoc(selfPartRef, {
          inRoom: false,
          leftAt: nowIso,
          updatedAt: serverTimestamp()
        });
      }
    }
  } catch (presenceErr) {
    console.warn(`[TaskFlow] Non-fatal: could not update participant presence at ${participantsPath}:`, presenceErr);
  }

  // Optional end-meeting system message only when caller is an invited participant (non-fatal)
  if (rawParticipantIds.includes(actorUid)) {
    try {
      await addDoc(collection(meetingsDb, 'meetings', meetingId, 'messages'), {
        meetingId,
        senderId: actorUid,
        senderName: exactName,
        senderRole: exactRole,
        kind: 'system',
        text: `${clampString(exactName, 80) || 'Participant'} ended the meeting.`,
        createdAt: serverTimestamp()
      });
    } catch (msgErr) {
      console.warn(`[TaskFlow] Non-fatal: could not post end-meeting message at ${messagesPath}:`, msgErr);
    }
  }

  return { alreadyCompleted: false, meeting: { ...existing, status: 'Completed', endedAt: nowIso } };
}

export async function findMeetingByCode(meetingCode, session) {
  await auth.authStateReady();
  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  const cleanCode = clampString(meetingCode, 32).toUpperCase();
  if (!cleanCode || !ID_PATTERN.test(cleanCode)) {
    throw new Error('Enter a valid meeting code (for example, MTG-123456).');
  }

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${actorUid}`, 'findMeetingByCode');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (users/${actorUid}) was not found in Firestore.`);
  }
  const rawUser = userSnap.data() || {};
  if (rawUser.status && !['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    throw new Error('Only Active accounts can join meetings.');
  }
  const exactRole = parseAllowedRole(rawUser.role);
  if (!exactRole) {
    throw new Error('Only Admin, Team Lead, Employee, or Intern accounts can join meetings.');
  }

  let snapDoc = null;
  try {
    const snap = await getDocs(
      query(collection(meetingsDb, 'meetings'), where('participantIds', 'array-contains', actorUid))
    );
    snapDoc =
      snap.docs.find((d) => String((d.data() && d.data().meetingCode) || '').toUpperCase() === cleanCode) ||
      null;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'meetings', 'findMeetingByCode');
  }

  if (!snapDoc) {
    throw new Error(
      `No invited meeting found with code "${cleanCode}". Verify the code or ask the meeting organizer to invite you.`
    );
  }

  return mapMeetingDoc(snapDoc);
}

export async function saveMeetingNotes(meetingId, notesPayload, session) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    throw new Error('Invalid meeting identifier.');
  }

  await auth.authStateReady();
  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${actorUid}`, 'saveMeetingNotes');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (users/${actorUid}) was not found in Firestore.`);
  }
  const rawUser = userSnap.data() || {};
  if (rawUser.status && !['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    throw new Error('Your account must be Active to save meeting notes.');
  }

  const exactName =
    typeof rawUser.name === 'string' && rawUser.name.trim()
      ? rawUser.name.trim().slice(0, 100)
      : clampString(session && session.name, 100) || 'Participant';

  const noteDocPayload = {
    meetingId: cleanMeetingId,
    agenda: clampString(notesPayload && notesPayload.agenda, 4000),
    discussion: clampString(notesPayload && notesPayload.discussion, 12000),
    decisions: clampString(notesPayload && notesPayload.decisions, 8000),
    actionItems: clampString(notesPayload && notesPayload.actionItems, 8000),
    updatedBy: actorUid,
    updatedByName: exactName,
    updatedAt: serverTimestamp()
  };

  const notePath = `meetings/${cleanMeetingId}/notes/shared`;
  try {
    await setDoc(doc(meetingsDb, 'meetings', cleanMeetingId, 'notes', 'shared'), noteDocPayload);
    return {
      ...noteDocPayload,
      id: 'shared',
      updatedAt: new Date().toISOString()
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, notePath, 'saveMeetingNotes', {
      userRole: rawUser.role || null,
      userStatus: rawUser.status || null
    });
  }
}

export async function saveMeetingTranscriptNote(meetingId, transcriptText, agendaText, session, options = {}) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    throw new Error('Invalid meeting identifier.');
  }

  await auth.authStateReady();
  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${actorUid}`, 'saveMeetingTranscriptNote');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (users/${actorUid}) was not found in Firestore.`);
  }
  const rawUser = userSnap.data() || {};
  if (rawUser.status && !['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    throw new Error('Your account must be Active to save meeting transcripts.');
  }

  const exactName =
    typeof rawUser.name === 'string' && rawUser.name.trim()
      ? rawUser.name.trim().slice(0, 100)
      : clampString(session && session.name, 100) || 'Participant';

  let mergedDiscussion = clampString(transcriptText, 12000);
  let totalDurationSec = Math.max(0, Math.round(Number(options && options.durationSec) || 0));

  if (options && options.append) {
    try {
      const existingSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId, 'notes', 'transcript'));
      if (existingSnap.exists()) {
        const prev = existingSnap.data() || {};
        const prevText = clampString(prev.discussion, 12000);
        const durMatch = /^durationSec:(\d+)$/.exec(String(prev.decisions || '').trim());
        if (durMatch) {
          totalDurationSec += Math.max(0, Number(durMatch[1]) || 0);
        }
        if (prevText && mergedDiscussion && prevText !== mergedDiscussion && !prevText.endsWith(mergedDiscussion)) {
          mergedDiscussion = clampString(`${prevText}\n${mergedDiscussion}`, 12000);
        } else if (prevText && !mergedDiscussion) {
          mergedDiscussion = prevText;
        }
      }
    } catch (_readErr) {
      // Non-fatal; proceed with current transcript
    }
  }

  const noteDocPayload = {
    meetingId: cleanMeetingId,
    agenda: clampString(agendaText, 4000),
    discussion: mergedDiscussion,
    decisions: totalDurationSec > 0 ? `durationSec:${totalDurationSec}` : '',
    actionItems: '',
    updatedBy: actorUid,
    updatedByName: exactName,
    updatedAt: serverTimestamp()
  };

  const notePath = `meetings/${cleanMeetingId}/notes/transcript`;
  try {
    await setDoc(doc(meetingsDb, 'meetings', cleanMeetingId, 'notes', 'transcript'), noteDocPayload);
    return {
      ...noteDocPayload,
      id: 'transcript',
      updatedAt: new Date().toISOString()
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, notePath, 'saveMeetingTranscriptNote', {
      userRole: rawUser.role || null,
      userStatus: rawUser.status || null
    });
  }
}

export async function getMeetingNotesAndMom(meetingId) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    throw new Error('Invalid meeting identifier.');
  }
  await auth.authStateReady();

  const [notesResult, transcriptResult, momResult, partsResult] = await Promise.allSettled([
    fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId, 'notes', 'shared')),
    fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId, 'notes', 'transcript')),
    fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId, 'mom', 'latest')),
    getDocs(collection(meetingsDb, 'meetings', cleanMeetingId, 'participants'))
  ]);

  const notes =
    notesResult.status === 'fulfilled' && notesResult.value.exists()
      ? mapMeetingNoteDoc(notesResult.value)
      : null;
  const transcriptNote =
    transcriptResult.status === 'fulfilled' && transcriptResult.value.exists()
      ? mapMeetingNoteDoc(transcriptResult.value)
      : null;
  const mom =
    momResult.status === 'fulfilled' && momResult.value.exists()
      ? mapMeetingMomDoc(momResult.value)
      : null;
  const participants =
    partsResult.status === 'fulfilled'
      ? partsResult.value.docs.map(mapMeetingParticipantDoc)
      : [];

  return {
    notes,
    transcriptNote,
    transcriptText: (transcriptNote && transcriptNote.discussion) || '',
    mom,
    participants
  };
}

export async function sendMeetingMessage(meetingId, text, session) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    throw new Error('Invalid meeting identifier.');
  }

  await auth.authStateReady();
  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }
  const cleanText = clampString(text, 2000);
  if (!cleanText) {
    throw new Error('Please enter a message before sending.');
  }

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${actorUid}`, 'sendMeetingMessage');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (users/${actorUid}) was not found in Firestore.`);
  }
  const rawUser = userSnap.data() || {};
  if (rawUser.status && !['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    throw new Error('Your account must be Active to send chat messages.');
  }

  const exactRole = normalizeRoleValue(rawUser.role, 'employee');
  const exactName =
    typeof rawUser.name === 'string' && rawUser.name.trim()
      ? rawUser.name.trim().slice(0, 100)
      : clampString(session && session.name, 100) || 'Participant';

  try {
    await addDoc(collection(meetingsDb, 'meetings', cleanMeetingId, 'messages'), {
      meetingId: cleanMeetingId,
      senderId: actorUid,
      senderName: exactName,
      senderRole: exactRole,
      kind: 'chat',
      text: cleanText,
      createdAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `meetings/${cleanMeetingId}/messages`, 'sendMeetingMessage', {
      userRole: rawUser.role || null,
      userStatus: rawUser.status || null
    });
  }
}

function inspectStartRecordingRuleConditions({
  actorUid,
  cleanMeetingId,
  existingRaw,
  userSnapExists,
  rawUser,
  updatePayload
}) {
  const expectedProjectId = (firebaseConfig && firebaseConfig.projectId) || 'taskflow-bae15';
  const expectedDatabaseId =
    (firebaseConfig && firebaseConfig.meetingsDatabaseId) || meetingsDatabaseId || '(default)';
  const actualProjectId = (meetingsDb && meetingsDb._databaseId && meetingsDb._databaseId.projectId) || null;
  const actualDatabaseId = (meetingsDb && meetingsDb._databaseId && meetingsDb._databaseId.database) || null;
  const dbTarget = {
    expectedProjectId,
    expectedDatabaseId,
    actualProjectId,
    actualDatabaseId,
    matchesExpectedDb:
      actualProjectId === expectedProjectId && actualDatabaseId === expectedDatabaseId
  };

  const rawParticipantIds = Array.isArray(existingRaw && existingRaw.participantIds)
    ? existingRaw.participantIds
    : [];
  const rawActiveIds = Array.isArray(existingRaw && existingRaw.activeParticipantIds)
    ? existingRaw.activeParticipantIds
    : [];
  const payloadKeys = Object.keys(updatePayload || {});
  const allowedAction4Keys = [
    'isRecording',
    'recordingStartedBy',
    'recordingStartedByName',
    'recordingConsentMessage',
    'updatedAt'
  ];

  let isValidMeetingIncoming = true;
  let isValidMeetingError = '';
  try {
    const mergedIncoming = {
      ...(existingRaw || {}),
      ...(updatePayload || {}),
      // serverTimestamp() sentinel becomes a Firestore Timestamp on server; preserve existing Timestamp for client-side schema check
      updatedAt:
        existingRaw && isFirestoreTimestampValue(existingRaw.updatedAt)
          ? existingRaw.updatedAt
          : { toDate: () => new Date() }
    };
    inspectMeetingDocCompatibility(mergedIncoming, cleanMeetingId);
  } catch (schemaErr) {
    isValidMeetingIncoming = false;
    isValidMeetingError = schemaErr instanceof Error ? schemaErr.message : String(schemaErr);
  }

  const hasUserStatus = Boolean(rawUser && 'status' in rawUser);
  const isActiveUser =
    Boolean(actorUid) &&
    Boolean(userSnapExists) &&
    (!hasUserStatus || ['Active', 'active', 'ACTIVE'].includes(rawUser.status));
  const isAdminUser = Boolean(isActiveUser && rawUser && rawUser.role === 'admin');
  const userNameVal = rawUser ? rawUser.name : undefined;
  const userDocNamePasses =
    !rawUser ||
    !('name' in rawUser) ||
    typeof userNameVal !== 'string' ||
    userNameVal === '' ||
    updatePayload.recordingStartedByName === userNameVal ||
    (userNameVal.length > 100 &&
      updatePayload.recordingStartedByName === userNameVal.slice(0, 100));

  const ruleChecks = {
    db_matchesExpectedNamedDb: dbTarget.matchesExpectedDb,
    wrapper_isSignedIn: Boolean(actorUid),
    wrapper_isValidMeetingId:
      typeof cleanMeetingId === 'string' &&
      cleanMeetingId.length >= 1 &&
      cleanMeetingId.length <= 128 &&
      ID_PATTERN.test(cleanMeetingId),
    wrapper_isValidMeetingIncoming: isValidMeetingIncoming,
    wrapper_immutableFieldsPreserved: true,
    wrapper_updatedAtIsServerTimestamp: Boolean(updatePayload && updatePayload.updatedAt),
    action4_userDocExists: Boolean(userSnapExists),
    action4_isActiveUser: isActiveUser,
    action4_isAdminOrActiveUser: isAdminUser || isActiveUser,
    action4_uidInParticipantIds: rawParticipantIds.includes(actorUid),
    action4_uidInActiveParticipantIds: rawActiveIds.includes(actorUid),
    action4_existingStatusNotCompleted:
      Boolean(existingRaw) && existingRaw.status !== 'Completed',
    action4_existingIsRecordingFalse:
      Boolean(existingRaw) && existingRaw.isRecording === false,
    action4_incomingIsRecordingTrue:
      Boolean(updatePayload) && updatePayload.isRecording === true,
    action4_incomingRecordingStartedByEqAuthUid:
      Boolean(updatePayload) && updatePayload.recordingStartedBy === actorUid,
    action4_incomingRecordingStartedByNameMinLen1:
      Boolean(updatePayload) &&
      typeof updatePayload.recordingStartedByName === 'string' &&
      updatePayload.recordingStartedByName.length >= 1 &&
      updatePayload.recordingStartedByName.length <= 100,
    action4_userDocNameMatches: userDocNamePasses,
    action4_incomingConsentMinLen10:
      Boolean(updatePayload) &&
      typeof updatePayload.recordingConsentMessage === 'string' &&
      updatePayload.recordingConsentMessage.length >= 10 &&
      updatePayload.recordingConsentMessage.length <= 300,
    action4_affectedKeysHasOnly5Fields:
      payloadKeys.length > 0 &&
      payloadKeys.every((k) => allowedAction4Keys.includes(k))
  };

  const failedConditions = Object.entries(ruleChecks)
    .filter(([, passed]) => passed !== true)
    .map(([key]) => key);

  const updatePayloadSummary = {
    keys: payloadKeys,
    isRecording: updatePayload ? updatePayload.isRecording : null,
    recordingStartedBy: updatePayload ? updatePayload.recordingStartedBy : null,
    recordingStartedByNameLength:
      updatePayload && typeof updatePayload.recordingStartedByName === 'string'
        ? updatePayload.recordingStartedByName.length
        : null,
    recordingConsentMessageLength:
      updatePayload && typeof updatePayload.recordingConsentMessage === 'string'
        ? updatePayload.recordingConsentMessage.length
        : null,
    hasServerTimestampUpdatedAt: Boolean(updatePayload && updatePayload.updatedAt)
  };

  return {
    dbTarget,
    ruleChecks,
    failedConditions,
    isValidMeetingError: isValidMeetingError || null,
    updatePayloadSummary
  };
}

export async function startMeetingRecording(meetingId, session, lifecycleMeta = {}) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    logMeetingApiLifecycle('startMeetingRecording', meetingId, lifecycleMeta, 'blocked:invalid-meeting-id');
    throw new Error('Invalid meeting identifier.');
  }
  if (!isExplicitRoomUserAction(lifecycleMeta, true)) {
    logMeetingApiLifecycle('startMeetingRecording', cleanMeetingId, lifecycleMeta, 'blocked:requires-explicit-user-action');
    throw new Error('Recording can only be started via an explicit user action inside an active meeting room.');
  }
  logMeetingApiLifecycle('startMeetingRecording', cleanMeetingId, lifecycleMeta, 'proceed');

  await auth.authStateReady();
  const actorUid = (auth.currentUser && auth.currentUser.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }
  if (session && session.uid && session.uid !== actorUid) {
    throw new Error('Your active Firebase Auth session changed. Please refresh and sign in again.');
  }

  const meetingPath = `meetings/${cleanMeetingId}`;
  const messagesPath = `meetings/${cleanMeetingId}/messages`;
  const userPath = `users/${actorUid}`;

  let existingSnap;
  try {
    existingSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, meetingPath, 'startMeetingRecording');
  }
  if (!existingSnap.exists()) {
    throw new Error('Meeting not found.');
  }

  const existingRaw = existingSnap.data() || {};
  if (existingRaw.status === 'Completed') {
    throw new Error('Cannot start recording on a completed meeting.');
  }

  const rawParticipantIds = Array.isArray(existingRaw.participantIds) ? existingRaw.participantIds : [];
  const rawActiveIds = Array.isArray(existingRaw.activeParticipantIds) ? existingRaw.activeParticipantIds : [];
  if (!rawParticipantIds.includes(actorUid)) {
    throw new Error('You must be listed as an invited participant (participantIds) to record this meeting.');
  }
  if (!rawActiveIds.includes(actorUid)) {
    throw new Error('You must join the meeting room (activeParticipantIds) before starting recording.');
  }
  if (existingRaw.isRecording === true) {
    return;
  }

  inspectMeetingDocCompatibility(existingRaw, cleanMeetingId);

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, userPath, 'startMeetingRecording');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (${userPath}) was not found in Firestore.`);
  }

  const rawUser = userSnap.data() || {};
  if (!['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    throw new Error(
      `Your account status is "${String(rawUser.status || 'missing')}" — Firestore rules require an Active account.`
    );
  }
  const speakerRole = parseAllowedRole(rawUser.role);
  if (!speakerRole) {
    throw new Error(`Your user role "${String(rawUser.role || 'missing')}" is invalid.`);
  }

  // Must match userDoc().name verbatim when present so rule anti-impersonation check passes
  const hasUserDocName = typeof rawUser.name === 'string' && rawUser.name !== '';
  const speakerName = hasUserDocName
    ? rawUser.name.slice(0, 100)
    : clampString(session && session.name, 100) || 'Participant';
  const consentMessage = `${speakerName} started audio recording & transcription (all participants informed).`.slice(0, 300);

  if (speakerName.length < 1 || consentMessage.length < 10) {
    throw new Error('Valid speaker name and participant consent notice are required to start recording.');
  }

  // Strictly update only the 5 fields permitted by /meetings/{meetingId} Action 4 in firestore.rules
  const updatePayload = {
    isRecording: true,
    recordingStartedBy: actorUid,
    recordingStartedByName: speakerName,
    recordingConsentMessage: consentMessage,
    updatedAt: serverTimestamp()
  };

  const preflightDiag = inspectStartRecordingRuleConditions({
    actorUid,
    cleanMeetingId,
    existingRaw,
    userSnapExists: userSnap.exists(),
    rawUser,
    updatePayload
  });

  try {
    await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId), updatePayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, meetingPath, 'startMeetingRecording', {
      userStatus: rawUser.status || null,
      userRole: rawUser.role || null,
      userHasName: hasUserDocName,
      userDocNameMatched: preflightDiag.ruleChecks.action4_userDocNameMatches,
      inParticipantIds: preflightDiag.ruleChecks.action4_uidInParticipantIds,
      inActiveParticipantIds: preflightDiag.ruleChecks.action4_uidInActiveParticipantIds,
      existingStatus: existingRaw.status || null,
      existingIsRecording: existingRaw.isRecording,
      consentLength: consentMessage.length,
      affectedKeys: Object.keys(updatePayload),
      dbTarget: preflightDiag.dbTarget,
      updatePayloadSummary: preflightDiag.updatePayloadSummary,
      ruleChecks: preflightDiag.ruleChecks,
      failedConditions: preflightDiag.failedConditions,
      isValidMeetingError: preflightDiag.isValidMeetingError
    });
  }

  try {
    await addDoc(collection(meetingsDb, 'meetings', cleanMeetingId, 'messages'), {
      meetingId: cleanMeetingId,
      senderId: actorUid,
      senderName: speakerName,
      senderRole: speakerRole,
      kind: 'system',
      text: consentMessage,
      createdAt: serverTimestamp()
    });
  } catch (msgErr) {
    console.warn(`[TaskFlow] Non-fatal: could not post recording-start message at ${messagesPath}:`, msgErr);
  }
}

export async function stopMeetingRecording(meetingId, session, lifecycleMeta = {}) {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) {
    logMeetingApiLifecycle('stopMeetingRecording', meetingId, lifecycleMeta, 'blocked:invalid-meeting-id');
    return;
  }
  if (!isExplicitRoomUserAction(lifecycleMeta, true)) {
    logMeetingApiLifecycle('stopMeetingRecording', cleanMeetingId, lifecycleMeta, 'blocked:requires-explicit-user-action');
    return;
  }
  logMeetingApiLifecycle('stopMeetingRecording', cleanMeetingId, lifecycleMeta, 'proceed');

  await auth.authStateReady();
  const actorUid = (auth.currentUser && auth.currentUser.uid) || '';
  if (!actorUid) {
    return;
  }

  const meetingPath = `meetings/${cleanMeetingId}`;
  const messagesPath = `meetings/${cleanMeetingId}/messages`;

  let existingSnap;
  try {
    existingSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', cleanMeetingId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, meetingPath, 'stopMeetingRecording');
  }
  if (!existingSnap.exists()) {
    return;
  }

  const existingRaw = existingSnap.data() || {};
  if (existingRaw.status === 'Completed' || existingRaw.isRecording !== true) {
    return;
  }

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${actorUid}`, 'stopMeetingRecording');
  }
  if (!userSnap.exists()) {
    return;
  }
  const rawUser = userSnap.data() || {};
  if (!['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    return;
  }

  const rawParticipantIds = Array.isArray(existingRaw.participantIds) ? existingRaw.participantIds : [];
  const rawActiveIds = Array.isArray(existingRaw.activeParticipantIds) ? existingRaw.activeParticipantIds : [];
  const isAuthorizedStopper =
    existingRaw.createdBy === actorUid ||
    existingRaw.recordingStartedBy === actorUid;

  if (!rawParticipantIds.includes(actorUid) || !rawActiveIds.includes(actorUid) || !isAuthorizedStopper) {
    return;
  }

  inspectMeetingDocCompatibility(existingRaw, cleanMeetingId);

  try {
    await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId), {
      isRecording: false,
      recordingStartedBy: '',
      recordingStartedByName: '',
      recordingConsentMessage: '',
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, meetingPath, 'stopMeetingRecording', {
      userStatus: rawUser.status || null,
      userRole: rawUser.role || null,
      inParticipantIds: rawParticipantIds.includes(actorUid),
      inActiveParticipantIds: rawActiveIds.includes(actorUid),
      existingStatus: existingRaw.status || null,
      existingIsRecording: existingRaw.isRecording
    });
  }

  const hasUserDocName = typeof rawUser.name === 'string' && rawUser.name !== '';
  const speakerName = hasUserDocName
    ? rawUser.name.slice(0, 100)
    : clampString(session && session.name, 100) || 'Participant';
  const speakerRole = normalizeRoleValue(rawUser.role, 'employee');
  try {
    await addDoc(collection(meetingsDb, 'meetings', cleanMeetingId, 'messages'), {
      meetingId: cleanMeetingId,
      senderId: actorUid,
      senderName: speakerName,
      senderRole: speakerRole,
      kind: 'system',
      text: `${speakerName} stopped audio recording.`,
      createdAt: serverTimestamp()
    });
  } catch (msgErr) {
    console.warn(`[TaskFlow] Non-fatal: could not post recording-stop message at ${messagesPath}:`, msgErr);
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Could not read audio recording.'));
    reader.readAsDataURL(blob);
  });
}

export async function transcribeMeetingAudio(audioBlobOrFile, options = {}, session = null) {
  if (!audioBlobOrFile || audioBlobOrFile.size === 0) {
    return { ok: true, emptySpeech: true, text: '', segments: [], detectedSpeakers: [] };
  }
  const maxBytes = 25 * 1024 * 1024;
  if (audioBlobOrFile.size > maxBytes) {
    throw new Error('Audio file exceeds the 25 MB limit. Please trim or compress the recording.');
  }

  const audioBase64 = await blobToBase64(audioBlobOrFile);
  const idToken = await getIdToken();
  const fileName =
    (options && options.fileName) ||
    (typeof audioBlobOrFile.name === 'string' ? audioBlobOrFile.name : '') ||
    '';

  const resp = await fetch('/api/meetings/transcribe', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({
      meetingId: clampString(options && options.meetingId, 128),
      audioBase64,
      mimeType: audioBlobOrFile.type || (options && options.mimeType) || '',
      fileName: clampString(fileName, 180),
      durationSec: Math.max(0, Math.min(7200, Math.round(Number(options && options.durationSec) || 0))),
      includeSpeakers: !(options && options.includeSpeakers === false),
      participants: Array.isArray(options && options.participants) ? options.participants.slice(0, 30) : []
    })
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || 'Gemini Speech-to-Text transcription failed.');
  }

  const text = clampString(data.text, 12000);
  const segments = Array.isArray(data.segments)
    ? data.segments
        .map((s) => ({
          speakerName: clampString(s && s.speakerName, 100) || (session && session.name) || 'Speaker 1',
          text: clampString(s && s.text, 10000)
        }))
        .filter((s) => s.text.length > 0)
    : [];
  const detectedSpeakers = Array.isArray(data.detectedSpeakers)
    ? data.detectedSpeakers.map((s) => clampString(s, 100)).filter(Boolean)
    : [];

  return {
    ok: true,
    emptySpeech: Boolean(data.emptySpeech || !text),
    text,
    segments,
    detectedSpeakers,
    recordedAt: data.recordedAt || new Date().toISOString(),
    durationSec: Number(data.durationSec || (options && options.durationSec) || 0),
    mimeType: data.mimeType || audioBlobOrFile.type || '',
    source: data.source || 'gemini-3.5-transcribe'
  };
}

export async function generateAiMomFromTranscript(payload) {
  const idToken = await getIdToken();
  const resp = await fetch('/api/meetings/generate-mom', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({
      meetingId: clampString(payload && payload.meetingId, 128),
      title: clampString(payload && payload.title, 160) || 'Untitled Meeting',
      agenda: clampString(payload && payload.agenda, 4000),
      meetingDate: clampString(payload && payload.meetingDate, 30),
      startTime: clampString(payload && payload.startTime, 20),
      durationLabel: clampString(payload && payload.durationLabel, 40),
      organizerName: clampString(payload && payload.organizerName, 100),
      meetingType: payload && payload.meetingType === 'In-person' ? 'In-person' : 'Online',
      participants: Array.isArray(payload && payload.participants) ? payload.participants.slice(0, 50) : [],
      transcriptText: clampString(payload && payload.transcriptText, 24000),
      transcriptSegments: Array.isArray(payload && payload.transcriptSegments)
        ? payload.transcriptSegments.slice(0, 300)
        : []
    })
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || 'Could not generate Minutes of Meeting from transcript.');
  }
  return data;
}

export async function transcribeAndSaveSegment(meetingId, audioBlob, durationSec, session) {
  if (!audioBlob || audioBlob.size === 0) {
    return { saved: false, sessionOnly: true, emptySpeech: true };
  }

  const data = await transcribeMeetingAudio(
    audioBlob,
    {
      meetingId,
      durationSec,
      includeSpeakers: true
    },
    session
  );

  const text = clampString(data.text, 10000);
  if (data.emptySpeech || !text) {
    return { saved: false, sessionOnly: true, emptySpeech: true };
  }

  const segment = {
    id: `seg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    meetingId,
    speakerId: (session && session.uid) || '',
    speakerName: clampString(session && session.name, 100) || 'Participant',
    text,
    recordedAt: data.recordedAt || new Date().toISOString(),
    durationSec: Number(data.durationSec || durationSec || 0),
    source: data.source || 'gemini-3.5-transcribe',
    sessionOnly: true
  };

  return {
    saved: true,
    sessionOnly: true,
    emptySpeech: false,
    id: segment.id,
    segment,
    text
  };
}

function splitLinesIntoList(rawText, fallback, maxItems = 50, maxLen = 500) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s\-*•\d.)]+/, '').trim().slice(0, maxLen))
    .filter((line) => line.length > 0)
    .slice(0, maxItems);
  return lines.length > 0 ? lines : fallback;
}

export function buildMomPayloadFromNotes(meeting, notes, participantsList = [], transcripts = [], session = null) {
  const cleanNotes = notes || {};
  const discussionPoints = splitLinesIntoList(cleanNotes.discussion, [], 50, 500);
  const decisionsList = splitLinesIntoList(cleanNotes.decisions, ['Not discussed'], 50, 500);
  const actionLines = splitLinesIntoList(cleanNotes.actionItems, [], 50, 500);

  const actionItems = actionLines.map((line) => ({
    item: line,
    responsiblePerson: 'Team',
    deadline: 'Not discussed'
  }));

  const attendeeNames =
    Array.isArray(participantsList) && participantsList.length > 0
      ? participantsList
          .filter((p) => p && (p.hasJoined || p.inRoom))
          .map((p) => p.name)
          .filter(Boolean)
      : [];
  const participants =
    attendeeNames.length > 0
      ? attendeeNames.slice(0, 50)
      : Array.isArray(meeting && meeting.participantNames) && meeting.participantNames.length > 0
        ? meeting.participantNames.slice(0, 50)
        : ['Not listed'];

  const transcriptLines = (Array.isArray(transcripts) ? transcripts : [])
    .map((s) => (s && s.text ? `${s.speakerName || 'Speaker'}: ${s.text}` : ''))
    .filter(Boolean);

  const combinedDiscussion =
    discussionPoints.length > 0
      ? discussionPoints
      : transcriptLines.length > 0
        ? transcriptLines.slice(0, 50).map((l) => l.slice(0, 500))
        : ['Not discussed'];

  const summaryParts = [];
  if (cleanNotes.agenda && cleanNotes.agenda.trim()) {
    summaryParts.push(`Agenda: ${cleanNotes.agenda.trim()}`);
  }
  if (discussionPoints.length > 0) {
    summaryParts.push(`Discussion: ${discussionPoints.join(' ')}`);
  }
  if (decisionsList.length > 0 && decisionsList[0] !== 'Not discussed') {
    summaryParts.push(`Decisions: ${decisionsList.join(' ')}`);
  }
  if (actionLines.length > 0) {
    summaryParts.push(`Action Items: ${actionLines.join('; ')}`);
  }

  const allWordsText = [
    cleanNotes.agenda || '',
    cleanNotes.discussion || '',
    cleanNotes.decisions || '',
    cleanNotes.actionItems || '',
    ...transcriptLines
  ]
    .join(' ')
    .trim();
  const wordCount = allWordsText ? allWordsText.split(/\s+/).filter(Boolean).length : 0;

  return {
    meetingId: (meeting && meeting.id) || '',
    meetingTitle: clampString((meeting && meeting.title) || 'Team Meeting', 160) || 'Team Meeting',
    meetingDateTime: `${(meeting && meeting.meetingDate) || 'Not specified'}${meeting && meeting.startTime ? ' at ' + meeting.startTime : ''}`.slice(0, 120),
    participants,
    agenda: clampString(cleanNotes.agenda || (meeting && meeting.agenda) || 'Not discussed', 4000) || 'Not discussed',
    keyDiscussionPoints: combinedDiscussion,
    importantDecisions: decisionsList,
    suggestions: ['Not discussed'],
    actionItems,
    deadlines: ['Not discussed'],
    nextMeetingDate: 'Not discussed',
    meetingSummary:
      clampString(summaryParts.join('\n\n'), 4000) ||
      'Minutes of Meeting saved from room notes and attendance records.',
    transcriptWordCount: wordCount,
    generatedByUid: (session && session.uid) || '',
    generatedByName: clampString(session && session.name, 100) || 'Participant'
  };
}

export async function saveMeetingMom(meetingOrId, momInput, session) {
  const cleanMeetingId = clampString(
    typeof meetingOrId === 'object' && meetingOrId ? meetingOrId.id : meetingOrId,
    128
  );
  if (!ID_PATTERN.test(cleanMeetingId)) {
    throw new Error('Invalid meeting identifier.');
  }

  await auth.authStateReady();
  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  let userSnap;
  try {
    userSnap = await fetchUserDocFresh(actorUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${actorUid}`, 'saveMeetingMom');
  }
  if (!userSnap.exists()) {
    throw new Error(`Your user profile (users/${actorUid}) was not found in Firestore.`);
  }
  const rawUser = userSnap.data() || {};
  if (rawUser.status && !['Active', 'active', 'ACTIVE'].includes(rawUser.status)) {
    throw new Error('Your account must be Active to save Minutes of Meeting.');
  }

  const exactName =
    typeof rawUser.name === 'string' && rawUser.name.trim()
      ? rawUser.name.trim().slice(0, 100)
      : clampString(session && session.name, 100) || 'Participant';

  const meetingObj = typeof meetingOrId === 'object' && meetingOrId ? meetingOrId : {};
  const cleanList = (arr, fallback) => {
    if (!Array.isArray(arr)) return fallback;
    const cleaned = arr
      .map((item) => clampString(item, 500))
      .filter((item) => item.length > 0)
      .slice(0, 50);
    return cleaned.length > 0 ? cleaned : fallback;
  };
  const cleanActionItems = Array.isArray(momInput && momInput.actionItems)
    ? momInput.actionItems
        .map((a) => {
          if (typeof a === 'string') {
            const text = clampString(a, 500);
            return text ? { item: text, responsiblePerson: 'Team', deadline: 'Not discussed' } : null;
          }
          if (!a || typeof a !== 'object') return null;
          const item = clampString(a.item, 500);
          if (!item) return null;
          return {
            item,
            responsiblePerson: clampString(a.responsiblePerson, 120) || 'Not discussed',
            deadline: clampString(a.deadline, 120) || 'Not discussed'
          };
        })
        .filter(Boolean)
        .slice(0, 50)
    : [];

  const momPayload = {
    meetingId: cleanMeetingId,
    meetingTitle: clampString((momInput && momInput.meetingTitle) || meetingObj.title || 'Team Meeting', 160) || 'Team Meeting',
    meetingDateTime:
      clampString(
        (momInput && momInput.meetingDateTime) ||
          `${meetingObj.meetingDate || 'Not specified'}${meetingObj.startTime ? ' at ' + meetingObj.startTime : ''}`,
        120
      ) || 'Not specified',
    participants: cleanList(momInput && momInput.participants, ['Not listed']),
    agenda: clampString((momInput && momInput.agenda) || meetingObj.agenda || 'Not discussed', 4000) || 'Not discussed',
    keyDiscussionPoints: cleanList(momInput && momInput.keyDiscussionPoints, ['Not discussed']),
    importantDecisions: cleanList(momInput && momInput.importantDecisions, ['Not discussed']),
    suggestions: cleanList(momInput && momInput.suggestions, ['Not discussed']),
    actionItems: cleanActionItems,
    deadlines: cleanList(momInput && momInput.deadlines, ['Not discussed']),
    nextMeetingDate: clampString(momInput && momInput.nextMeetingDate, 200) || 'Not discussed',
    meetingSummary: clampString(momInput && momInput.meetingSummary, 4000) || 'Meeting minutes saved.',
    transcriptWordCount: Math.max(
      0,
      Math.min(1000000, Math.round(Number(momInput && momInput.transcriptWordCount) || 0))
    ),
    generatedByUid: actorUid,
    generatedByName: exactName,
    generatedAt: serverTimestamp()
  };

  const momPath = `meetings/${cleanMeetingId}/mom/latest`;
  try {
    await setDoc(doc(meetingsDb, 'meetings', cleanMeetingId, 'mom', 'latest'), momPayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, momPath, 'saveMeetingMom', {
      userRole: rawUser.role || null,
      userStatus: rawUser.status || null
    });
  }

  try {
    await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId), {
      momStatus: 'generated',
      momError: '',
      updatedAt: serverTimestamp()
    });
  } catch (statusErr) {
    console.warn('[TaskFlow] Non-fatal: could not update momStatus on parent meeting:', statusErr);
  }

  return {
    ...momPayload,
    id: 'latest',
    generatedAt: new Date().toISOString(),
    savedInFirestore: true
  };
}

export function computeMeetingDurationLabel(meeting, transcriptNote = null) {
  let totalSec = 0;
  const startMs = meeting && meeting.startedAt ? Date.parse(meeting.startedAt) : NaN;
  const endMs = meeting && meeting.endedAt ? Date.parse(meeting.endedAt) : NaN;
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
    totalSec = Math.round((endMs - startMs) / 1000);
  }
  if (totalSec <= 0 && transcriptNote && transcriptNote.decisions) {
    const m = /^durationSec:(\d+)$/.exec(String(transcriptNote.decisions).trim());
    if (m) totalSec = Number(m[1]) || 0;
  }
  if (totalSec <= 0) return '';
  if (totalSec < 60) return `${totalSec} sec`;
  const mins = Math.round(totalSec / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs} hr ${remMins} min` : `${hrs} hr`;
}

export async function updateMeetingMomStatus(meetingId, momStatus, momError = '') {
  const cleanMeetingId = clampString(meetingId, 128);
  if (!ID_PATTERN.test(cleanMeetingId)) return;
  const allowedStatuses = ['none', 'generating', 'generated', 'unavailable', 'error'];
  const cleanStatus = allowedStatuses.includes(momStatus) ? momStatus : 'error';
  const cleanError = clampString(momError, 500);
  try {
    await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId), {
      momStatus: cleanStatus,
      momError: cleanError,
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    console.warn(`[TaskFlow] Could not update momStatus (${cleanStatus}) on meetings/${cleanMeetingId}:`, err);
  }
}

export async function generateAndSaveMeetingMom(
  meetingOrId,
  session,
  sessionTranscripts = [],
  _manualNotesUnused = null,
  participantsList = [],
  options = {}
) {
  let meeting = null;
  if (meetingOrId && typeof meetingOrId === 'object') {
    meeting = meetingOrId;
  } else {
    const meetingId = clampString(meetingOrId, 128);
    try {
      const mSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', meetingId));
      if (!mSnap.exists()) throw new Error('Meeting not found.');
      meeting = mapMeetingDoc(mSnap);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `meetings/${meetingId}`, 'generateAndSaveMeetingMom');
    }
  }

  let validSegments = (Array.isArray(sessionTranscripts) ? sessionTranscripts : [])
    .map((seg) => ({
      speakerName: clampString(seg && seg.speakerName, 100) || 'Participant',
      text: clampString(seg && seg.text, 10000),
      recordedAt: clampString(seg && seg.recordedAt, 40)
    }))
    .filter((seg) => seg.text.length > 0);

  let transcriptNote = options && options.transcriptNote ? options.transcriptNote : null;
  if (!transcriptNote) {
    try {
      const transSnap = await fetchDocFresh(doc(meetingsDb, 'meetings', meeting.id, 'notes', 'transcript'));
      if (transSnap.exists()) {
        transcriptNote = mapMeetingNoteDoc(transSnap);
      }
    } catch (_err) {
      // Non-fatal
    }
  }

  let transcriptText = clampString(
    (options && options.transcriptText) || (transcriptNote && transcriptNote.discussion) || '',
    24000
  );

  // Also check read-only /transcripts subcollection if present
  if (validSegments.length === 0 && !transcriptText) {
    try {
      const subSnap = await getDocs(collection(meetingsDb, 'meetings', meeting.id, 'transcripts'));
      if (!subSnap.empty) {
        validSegments = subSnap.docs
          .map((d) => {
            const data = d.data() || {};
            return {
              speakerName: clampString(data.speakerName, 100) || 'Participant',
              text: clampString(data.text, 10000),
              recordedAt: toIso(data.recordedAt)
            };
          })
          .filter((seg) => seg.text.length > 0);
      }
    } catch (_subErr) {
      // Non-fatal
    }
  }

  // Strictly refuse to fabricate MoM from manual Take Notes when no audio transcript exists
  const combinedTextForCount =
    transcriptText ||
    validSegments
      .map((s) => `${s.speakerName}: ${s.text}`)
      .join('\n')
      .trim();
  const wordCount = combinedTextForCount ? combinedTextForCount.split(/\s+/).filter(Boolean).length : 0;

  if (wordCount === 0) {
    const isNoSpeech = Boolean(
      options &&
        (options.reason === 'no_speech' || options.unavailableReason === 'No speech detected.')
    );
    const reasonCode = isNoSpeech ? 'no_speech' : 'unavailable';
    const unavailableMsg = isNoSpeech
      ? 'No speech detected.'
      : 'MoM is unavailable because no meeting recording or transcript was found.';
    await updateMeetingMomStatus(meeting.id, 'unavailable', unavailableMsg);
    return {
      ok: false,
      reason: reasonCode,
      message: unavailableMsg
    };
  }

  await updateMeetingMomStatus(meeting.id, 'generating', '');

  const attendedNames = (Array.isArray(participantsList) ? participantsList : [])
    .filter((p) => p && (p.hasJoined || p.inRoom) && p.name)
    .map((p) => p.name);
  const participantNames =
    attendedNames.length > 0
      ? Array.from(new Set(attendedNames))
      : Array.isArray(meeting.participantNames)
        ? meeting.participantNames
        : [];
  const durationLabel = computeMeetingDurationLabel(meeting, transcriptNote);

  try {
    const data = await generateAiMomFromTranscript({
      meetingId: meeting.id,
      title: meeting.title || 'Untitled Meeting',
      agenda: meeting.agenda || '',
      meetingDate: meeting.meetingDate || '',
      startTime: meeting.startTime || '',
      durationLabel,
      organizerName: meeting.createdByName || '',
      meetingType: meeting.meetingType === 'In-person' ? 'In-person' : 'Online',
      participants: participantNames,
      transcriptText: combinedTextForCount,
      transcriptSegments: validSegments
    });

    if (data && data.ok && data.mom) {
      const savedMom = await saveMeetingMom(meeting, data.mom, session);
      return { ok: true, savedInFirestore: true, mom: savedMom };
    }

    const unavailableReason = 'MoM is unavailable because no meeting recording or transcript was found.';
    await updateMeetingMomStatus(meeting.id, 'unavailable', unavailableReason);
    return {
      ok: false,
      reason: 'unavailable',
      message: unavailableReason
    };
  } catch (aiErr) {
    const errMsg = clampString((aiErr && aiErr.message) || 'Could not generate Minutes of Meeting from audio transcript.', 480);
    await updateMeetingMomStatus(meeting.id, 'error', errMsg);
    throw aiErr;
  }
}

export function subscribeMeetingSignals(meetingId, recipientUid, onSignals, onError) {
  const cleanMeetingId = clampString(meetingId, 128);
  const cleanRecipientUid = clampString(recipientUid, 128);
  if (!ID_PATTERN.test(cleanMeetingId) || !ID_PATTERN.test(cleanRecipientUid)) {
    return () => {};
  }

  const signalsPath = `meetings/${cleanMeetingId}/signals`;
  const q = query(
    collection(meetingsDb, 'meetings', cleanMeetingId, 'signals'),
    where('recipientId', '==', cleanRecipientUid)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const added = snapshot
        .docChanges()
        .filter((change) => change.type === 'added')
        .map((change) => mapMeetingSignalDoc(change.doc))
        .sort((a, b) => {
          const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
          const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
          if (tA !== tB) return tA - tB;
          return a.seq - b.seq;
        });

      if (added.length > 0 && typeof onSignals === 'function') {
        onSignals(added);
      }
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, signalsPath, 'subscribeMeetingSignals');
      } catch (wrappedErr) {
        if (typeof onError === 'function') {
          onError(wrappedErr);
        }
      }
    }
  );
}

export async function sendMeetingSignal(meetingId, signalData) {
  const actorUid = (auth.currentUser && auth.currentUser.uid) || '';
  if (!actorUid) {
    throw new Error('Authentication required. Please sign in again.');
  }

  const cleanMeetingId = clampString(meetingId, 128);
  const recipientId = clampString(signalData && signalData.recipientId, 128);
  const callId = clampString(signalData && signalData.callId, 128);
  const type = clampString(signalData && signalData.type, 32);
  const rawPayload = (signalData && signalData.payload && typeof signalData.payload === 'object')
    ? signalData.payload
    : {};
  const seq = Math.max(0, Math.min(1000000, Math.trunc(Number(signalData && signalData.seq) || 0)));

  if (!ID_PATTERN.test(cleanMeetingId) || !ID_PATTERN.test(recipientId) || !ID_PATTERN.test(callId)) {
    throw new Error('Invalid signaling identifier.');
  }
  if (recipientId === actorUid) {
    throw new Error('Cannot send WebRTC signal to yourself.');
  }
  if (!['offer', 'answer', 'ice-candidate', 'hangup', 'reject', 'busy'].includes(type)) {
    throw new Error(`Unsupported WebRTC signal type: ${type}`);
  }

  let normalizedPayload;
  if (type === 'offer' || type === 'answer') {
    const sdp = String(rawPayload.sdp || '').slice(0, 32768);
    if (!sdp) {
      throw new Error(`Missing SDP payload for WebRTC ${type}.`);
    }
    normalizedPayload = { type, sdp };
  } else if (type === 'ice-candidate') {
    const rawIdx = rawPayload.sdpMLineIndex;
    const sdpMLineIndex =
      typeof rawIdx === 'number' && Number.isFinite(rawIdx) && rawIdx >= -1 && rawIdx <= 32
        ? Math.trunc(rawIdx)
        : -1;
    normalizedPayload = {
      candidate: String(rawPayload.candidate || '').slice(0, 2048),
      sdpMid: String(rawPayload.sdpMid || '').slice(0, 64),
      sdpMLineIndex
    };
  } else {
    normalizedPayload = {
      reason: clampString(rawPayload.reason || type, 200) || type
    };
  }

  const signalsPath = `meetings/${cleanMeetingId}/signals`;
  try {
    const docRef = await addDoc(collection(meetingsDb, 'meetings', cleanMeetingId, 'signals'), {
      meetingId: cleanMeetingId,
      senderId: actorUid,
      recipientId,
      callId,
      type,
      payload: normalizedPayload,
      seq,
      createdAt: serverTimestamp()
    });
    return { id: docRef.id };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, signalsPath, 'sendMeetingSignal', {
      type,
      recipientId,
      callId
    });
  }
}

export async function deleteMeetingSignal(meetingId, signalId) {
  const cleanMeetingId = clampString(meetingId, 128);
  const cleanSignalId = clampString(signalId, 128);
  if (!ID_PATTERN.test(cleanMeetingId) || !ID_PATTERN.test(cleanSignalId)) return;
  try {
    await deleteDoc(doc(meetingsDb, 'meetings', cleanMeetingId, 'signals', cleanSignalId));
  } catch (_err) {
    // Non-fatal signal cleanup
  }
}

export async function cleanupMeetingSignalsForUser(meetingId, uid) {
  const cleanMeetingId = clampString(meetingId, 128);
  const cleanUid = clampString(uid || (auth.currentUser && auth.currentUser.uid), 128);
  if (!ID_PATTERN.test(cleanMeetingId) || !ID_PATTERN.test(cleanUid)) return;
  try {
    const [inSnap, outSnap] = await Promise.all([
      getDocs(query(collection(meetingsDb, 'meetings', cleanMeetingId, 'signals'), where('recipientId', '==', cleanUid))),
      getDocs(query(collection(meetingsDb, 'meetings', cleanMeetingId, 'signals'), where('senderId', '==', cleanUid)))
    ]);
    const refMap = new Map();
    inSnap.docs.forEach((d) => refMap.set(d.id, d.ref));
    outSnap.docs.forEach((d) => refMap.set(d.id, d.ref));
    const refs = Array.from(refMap.values());
    for (let i = 0; i < refs.length; i += 400) {
      const batch = writeBatch(meetingsDb);
      refs.slice(i, i + 400).forEach((r) => batch.delete(r));
      await batch.commit();
    }
  } catch (_err) {
    // Non-fatal signal cleanup
  }
}

export async function deleteMeeting(meetingId) {
  const actorUid = (auth.currentUser && auth.currentUser.uid) || '';
  try {
    const [partsSnap, msgsSnap, notesSnap, transSnap, momSnap] = await Promise.all([
      getDocs(collection(meetingsDb, 'meetings', meetingId, 'participants')),
      getDocs(collection(meetingsDb, 'meetings', meetingId, 'messages')),
      getDocs(collection(meetingsDb, 'meetings', meetingId, 'notes')),
      getDocs(collection(meetingsDb, 'meetings', meetingId, 'transcripts')),
      getDocs(collection(meetingsDb, 'meetings', meetingId, 'mom'))
    ]);

    let signalRefs = [];
    try {
      const sigSnap = await getDocs(collection(meetingsDb, 'meetings', meetingId, 'signals'));
      signalRefs = sigSnap.docs.map((d) => d.ref);
    } catch (_sigErr) {
      if (actorUid && ID_PATTERN.test(actorUid)) {
        try {
          const [inSnap, outSnap] = await Promise.all([
            getDocs(query(collection(meetingsDb, 'meetings', meetingId, 'signals'), where('recipientId', '==', actorUid))),
            getDocs(query(collection(meetingsDb, 'meetings', meetingId, 'signals'), where('senderId', '==', actorUid)))
          ]);
          const seen = new Map();
          inSnap.docs.forEach((d) => seen.set(d.id, d.ref));
          outSnap.docs.forEach((d) => seen.set(d.id, d.ref));
          signalRefs = Array.from(seen.values());
        } catch (_fallbackErr) {
          signalRefs = [];
        }
      }
    }

    const allRefs = [
      ...partsSnap.docs.map((d) => d.ref),
      ...msgsSnap.docs.map((d) => d.ref),
      ...notesSnap.docs.map((d) => d.ref),
      ...transSnap.docs.map((d) => d.ref),
      ...momSnap.docs.map((d) => d.ref),
      ...signalRefs,
      doc(meetingsDb, 'meetings', meetingId)
    ];
    for (let i = 0; i < allRefs.length; i += 400) {
      const batch = writeBatch(meetingsDb);
      allRefs.slice(i, i + 400).forEach((ref) => batch.delete(ref));
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `meetings/${meetingId}`, 'deleteMeeting');
  }
}

const lastPresenceCheckByMeeting = new Map();
const inFlightReconcileIds = new Set();

export async function pingMeetingHeartbeat(meetingId, uid) {
  const cleanMeetingId = clampString(meetingId, 128);
  const cleanUid = clampString(uid || (auth.currentUser && auth.currentUser.uid), 128);
  if (!ID_PATTERN.test(cleanMeetingId) || !ID_PATTERN.test(cleanUid)) return;
  try {
    await updateDoc(doc(meetingsDb, 'meetings', cleanMeetingId, 'participants', cleanUid), {
      updatedAt: serverTimestamp()
    });
  } catch (_err) {
    // Non-fatal: participant doc may not exist or meeting may have just completed
  }
}

export async function reconcileMeetingPresence(meeting, session) {
  if (!meeting || !meeting.id || meeting.status !== 'Ongoing') return;
  const activeIds = Array.isArray(meeting.activeParticipantIds) ? meeting.activeParticipantIds : [];
  if (activeIds.length === 0) return;

  const actorUid = (auth.currentUser && auth.currentUser.uid) || (session && session.uid) || '';
  if (!actorUid) return;

  const canManage =
    meeting.createdBy === actorUid ||
    activeIds.includes(actorUid);
  if (!canManage) return;

  const nowMs = Date.now();
  const lastCheck = lastPresenceCheckByMeeting.get(meeting.id) || 0;
  if (nowMs - lastCheck < MEETING_HEARTBEAT_INTERVAL_MS) return;
  if (inFlightReconcileIds.has(meeting.id)) return;

  lastPresenceCheckByMeeting.set(meeting.id, nowMs);
  inFlightReconcileIds.add(meeting.id);
  try {
    const partsSnap = await getDocs(collection(meetingsDb, 'meetings', meeting.id, 'participants'));
    const partMap = new Map();
    let anyHasJoined = false;
    partsSnap.docs.forEach((d) => {
      const mapped = mapMeetingParticipantDoc(d);
      if (mapped.hasJoined) anyHasJoined = true;
      partMap.set(mapped.uid, mapped);
    });

    const freshActiveIds = [];
    const staleActiveIds = [];
    activeIds.forEach((uid) => {
      if (uid === actorUid) {
        freshActiveIds.push(uid);
        return;
      }
      const partDoc = partMap.get(uid);
      if (isParticipantDocStale(partDoc, nowMs, MEETING_STALE_TTL_MS, false)) {
        staleActiveIds.push(uid);
      } else {
        freshActiveIds.push(uid);
      }
    });

    if (staleActiveIds.length === 0) return;

    const nowIso = new Date().toISOString();
    const isOrganizer = meeting.createdBy === actorUid;

    if (isOrganizer) {
      for (const staleUid of staleActiveIds) {
        const staleDoc = partMap.get(staleUid);
        if (staleDoc && staleDoc.inRoom) {
          try {
            await updateDoc(doc(meetingsDb, 'meetings', meeting.id, 'participants', staleUid), {
              inRoom: false,
              leftAt: nowIso,
              updatedAt: serverTimestamp()
            });
          } catch (_err) {
            // Non-fatal
          }
        }
      }
    }

    if (freshActiveIds.length === 0 && anyHasJoined) {
      const completePayload = {
        status: 'Completed',
        activeParticipantIds: [],
        endedAt: serverTimestamp(),
        isRecording: false,
        recordingStartedBy: '',
        recordingStartedByName: '',
        recordingConsentMessage: '',
        updatedAt: serverTimestamp()
      };
      await updateDoc(doc(meetingsDb, 'meetings', meeting.id), completePayload);
    }
  } catch (err) {
    console.warn('[TaskFlow] Stale meeting presence reconciliation skipped:', err);
  } finally {
    inFlightReconcileIds.delete(meeting.id);
  }
}

export function startMeetingPresenceMonitor(session) {
  if (!session || !session.uid) return () => {};
  let latestMeetings = [];
  let lastHeartbeatAt = 0;

  const runTick = async (forceHeartbeat = false) => {
    const uid = (auth.currentUser && auth.currentUser.uid) || session.uid;
    if (!uid) return;
    const ongoingMeetings = latestMeetings.filter((m) => m.status === 'Ongoing');
    const nowMs = Date.now();

    if (forceHeartbeat || nowMs - lastHeartbeatAt >= MEETING_HEARTBEAT_INTERVAL_MS - 5000) {
      const myActiveMeetings = ongoingMeetings.filter(
        (m) => Array.isArray(m.activeParticipantIds) && m.activeParticipantIds.includes(uid)
      );
      if (myActiveMeetings.length > 0) {
        lastHeartbeatAt = nowMs;
        await Promise.all(myActiveMeetings.map((m) => pingMeetingHeartbeat(m.id, uid)));
      }
    }

    for (const m of ongoingMeetings) {
      if (Array.isArray(m.activeParticipantIds) && m.activeParticipantIds.length > 0) {
        await reconcileMeetingPresence(m, session);
      }
    }
  };

  const unsub = subscribeMeetings(
    session,
    (meetings) => {
      latestMeetings = meetings;
      runTick(false);
    },
    () => {}
  );

  const timerId = setInterval(() => {
    runTick(true);
  }, MEETING_HEARTBEAT_INTERVAL_MS);

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      const nowMs = Date.now();
      runTick(nowMs - lastHeartbeatAt >= 20000);
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    clearInterval(timerId);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    unsub();
  };
}

export const API = {
  MEETING_HEARTBEAT_INTERVAL_MS,
  MEETING_STALE_TTL_MS,
  getAuthStatus,
  setupAdmin,
  login,
  logout,
  getMe,
  refreshUserProfile,
  subscribeCurrentUser,
  updateCurrentProfile,
  computeEmployeeStats,
  computeDashboardCounts,
  syncDirectoryMember,
  syncAllUsersToDirectory,
  subscribeDirectory,
  subscribeUsers,
  subscribeEmployees,
  subscribeTasks,
  subscribeMeetings,
  subscribeNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  subscribeMeetingRoom,
  subscribeMeetingSignals,
  subscribeTaskDetails,
  listEmployees,
  getNextEmployeeId,
  createEmployee,
  updateEmployee,
  sendPasswordReset,
  sendEmployeePasswordReset,
  deleteEmployee,
  getEmployeeDetails,
  getNextTaskCode,
  createTask,
  updateTask,
  updateTaskProgress,
  addTaskComment,
  deleteTask,
  exportWorkspace,
  createMeeting,
  updateMeeting,
  findMeetingByCode,
  inviteEmployeesToMeeting,
  joinMeetingRoom,
  inspectLeaveImpact,
  leaveMeetingRoom,
  endMeetingRoom,
  pingMeetingHeartbeat,
  reconcileMeetingPresence,
  startMeetingPresenceMonitor,
  saveMeetingNotes,
  saveMeetingTranscriptNote,
  getMeetingNotesAndMom,
  buildMomPayloadFromNotes,
  computeMeetingDurationLabel,
  updateMeetingMomStatus,
  saveMeetingMom,
  sendMeetingMessage,
  sendMeetingSignal,
  deleteMeetingSignal,
  cleanupMeetingSignalsForUser,
  startMeetingRecording,
  stopMeetingRecording,
  transcribeMeetingAudio,
  generateAiMomFromTranscript,
  transcribeAndSaveSegment,
  generateAndSaveMeetingMom,
  deleteMeeting
};

window.CTM = window.CTM || {};
window.CTM.API = API;
