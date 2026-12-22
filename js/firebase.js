import { deleteApp, getApp, getApps, initializeApp } from 'firebase/app';
import {
  EmailAuthProvider,
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  updateProfile
} from 'firebase/auth';
import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

export const db =
  firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== '(default)'
    ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
    : getFirestore(app);

export const meetingsDatabaseId = firebaseConfig.meetingsDatabaseId || '(default)';

export const meetingsDb =
  meetingsDatabaseId && meetingsDatabaseId !== '(default)'
    ? getFirestore(app, meetingsDatabaseId)
    : getFirestore(app);

export const auth = getAuth(app);

export const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
});

export function handleFirestoreError(error, operationType, path, functionName = '', details = null) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    ...(functionName ? { functionName } : {}),
    authInfo: {
      userId: auth.currentUser ? auth.currentUser.uid : null,
      email: auth.currentUser ? auth.currentUser.email : null,
      emailVerified: auth.currentUser ? auth.currentUser.emailVerified : null,
      isAnonymous: auth.currentUser ? auth.currentUser.isAnonymous : null,
      tenantId: auth.currentUser ? auth.currentUser.tenantId : null,
      providerInfo:
        auth.currentUser && Array.isArray(auth.currentUser.providerData)
          ? auth.currentUser.providerData.map((provider) => ({
              providerId: provider.providerId,
              email: provider.email
            }))
          : []
    },
    operationType,
    path,
    ...(details && typeof details === 'object' ? { details } : {})
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

export async function testMeetingsConnection() {
  try {
    await getDocFromServer(doc(meetingsDb, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn(`Unable to reach meetings database "${meetingsDatabaseId}". Verify it exists in Firebase Console.`);
    }
  }
}

testConnection();
testMeetingsConnection();

/**
 * Provision a Firebase Auth Email/Password user for a new employee
 * using a secondary app instance so the active Admin session stays signed in.
 */
export async function createEmployeeAuthUser(email, password) {
  const secondaryName = 'TaskFlowProvisioner_' + Date.now();
  const secondaryApp = initializeApp(firebaseConfig, secondaryName);
  const secondaryAuth = getAuth(secondaryApp);
  try {
    const credential = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    return credential.user.uid;
  } finally {
    try {
      await signOut(secondaryAuth);
    } catch (_err) {
      // Ignore sign-out cleanup error
    }
    try {
      await deleteApp(secondaryApp);
    } catch (_err) {
      // Ignore app cleanup error
    }
  }
}

export async function getIdToken(forceRefresh = false) {
  await auth.authStateReady();
  if (!auth.currentUser) {
    throw new Error('Authentication required. Please sign in again.');
  }
  return auth.currentUser.getIdToken(forceRefresh);
}

export {
  EmailAuthProvider,
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  createUserWithEmailAndPassword,
  deleteDoc,
  doc,
  firebaseConfig,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onAuthStateChanged,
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
};
