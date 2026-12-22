/**
 * Multi-User Peer-to-Peer WebRTC Mesh & DataChannel State Sync for TaskFlow Meet.
 * Uses Cloud Firestore scoped signaling (`meetings/{meetingId}/signals`) for cross-device / cross-browser calls.
 */
import { API } from './api.js';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' }
];

const STALE_OFFER_MS = 90 * 1000;

const state = {
  activeMeetingRoomId: null,
  roomSessionToken: 0,
  meeting: null,
  participants: [],
  session: null,
  isCompleted: false,
  isInRoom: false,

  signalsUnsub: null,
  subscribedMeetingId: null,
  subscribedUid: null,

  peers: new Map(), // remoteUid -> PeerEntry
  processedSignalIds: new Set(),

  localMedia: {
    micStream: null,
    camStream: null,
    screenStream: null,
    micOn: false,
    camOn: false,
    screenOn: false,
    handRaised: false,
    reaction: ''
  },

  onStateChange: null,
  isCleaningUp: false
};

function notifyStateChange() {
  if (typeof state.onStateChange === 'function') {
    try {
      state.onStateChange(getPeerStates());
    } catch (err) {
      console.warn('[TaskFlow WebRTC] State listener error:', err);
    }
  }
}

function getMyUid() {
  return (state.session && state.session.uid) || '';
}

function isUserCurrentlyActiveInRoom(uid) {
  if (!uid || !state.meeting || state.isCompleted) return false;
  return (
    Array.isArray(state.meeting.activeParticipantIds) &&
    state.meeting.activeParticipantIds.includes(uid)
  );
}

function getOtherActiveUids() {
  const myUid = getMyUid();
  if (!myUid || !state.meeting || !Array.isArray(state.meeting.activeParticipantIds)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  state.meeting.activeParticipantIds.forEach((uid) => {
    if (!uid || uid === myUid || seen.has(uid)) return;
    seen.add(uid);
    out.push(uid);
  });
  return out;
}

function makePairCallId(uidA, uidB) {
  const pair = [String(uidA || ''), String(uidB || '')].sort().join('_');
  const clean = pair.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 110);
  return `room_${clean}`;
}

function getLocalRoomStatePayload() {
  const lm = state.localMedia;
  return {
    type: 'room-state',
    micOn: Boolean(lm.micOn),
    camOn: Boolean(lm.camOn && lm.camStream),
    screenOn: Boolean(lm.screenOn && lm.screenStream),
    camStreamId: lm.camOn && lm.camStream ? lm.camStream.id : '',
    screenStreamId: lm.screenOn && lm.screenStream ? lm.screenStream.id : '',
    handRaised: Boolean(lm.handRaised),
    reaction: String(lm.reaction || '')
  };
}

async function sendSignalSafe(peer, type, payload) {
  const meetingId = state.meeting && state.meeting.id;
  const myUid = getMyUid();
  if (!meetingId || !myUid || !peer || !peer.remoteUid) return;
  if (!isUserCurrentlyActiveInRoom(myUid) || !isUserCurrentlyActiveInRoom(peer.remoteUid)) {
    return;
  }

  const seq = Math.min(1000000, peer.signalSeq++);
  try {
    await API.sendMeetingSignal(meetingId, {
      recipientId: peer.remoteUid,
      callId: peer.callId,
      type,
      payload,
      seq
    });
  } catch (err) {
    console.warn(`[TaskFlow WebRTC] Could not send ${type} signal to ${peer.remoteUid}:`, err);
  }
}

function sendDataChannelState(peer) {
  if (!peer || !peer.dataChannel || peer.dataChannel.readyState !== 'open') return;
  try {
    peer.dataChannel.send(JSON.stringify(getLocalRoomStatePayload()));
  } catch (_err) {
    // Non-fatal
  }
}

function broadcastLocalState() {
  state.peers.forEach((peer) => {
    sendDataChannelState(peer);
  });
}

function classifyRemoteVideoStreams(peer) {
  const rs = peer.remoteState;
  const videoTracks = Array.from(peer.remoteVideoTracks.values()).filter(
    (item) => item && item.track && item.track.readyState !== 'ended'
  );

  let nextCamStream = null;
  let nextScreenStream = null;

  videoTracks.forEach(({ track, streamId }) => {
    if (rs.screenStreamId && streamId === rs.screenStreamId) {
      nextScreenStream = new MediaStream([track]);
    } else if (rs.camStreamId && streamId === rs.camStreamId) {
      nextCamStream = new MediaStream([track]);
    } else if (rs.screenOn && !rs.camOn && !nextScreenStream) {
      nextScreenStream = new MediaStream([track]);
    } else if (!nextCamStream) {
      nextCamStream = new MediaStream([track]);
    } else if (!nextScreenStream) {
      nextScreenStream = new MediaStream([track]);
    }
  });

  if (!rs.camOn && peer.remoteStateSynced) {
    nextCamStream = null;
  }
  if (!rs.screenOn && peer.remoteStateSynced) {
    nextScreenStream = null;
  }

  peer.remoteCamStream = nextCamStream;
  peer.remoteScreenStream = nextScreenStream;
}

function bindDataChannel(peer, channel) {
  peer.dataChannel = channel;
  channel.onopen = () => {
    sendDataChannelState(peer);
    notifyStateChange();
  };
  channel.onclose = () => {
    notifyStateChange();
  };
  channel.onmessage = (event) => {
    try {
      const msg = JSON.parse(String(event.data || '{}'));
      if (msg && msg.type === 'room-state') {
        peer.remoteStateSynced = true;
        peer.remoteState = {
          micOn: Boolean(msg.micOn),
          camOn: Boolean(msg.camOn),
          screenOn: Boolean(msg.screenOn),
          camStreamId: typeof msg.camStreamId === 'string' ? msg.camStreamId : '',
          screenStreamId: typeof msg.screenStreamId === 'string' ? msg.screenStreamId : '',
          handRaised: Boolean(msg.handRaised),
          reaction: typeof msg.reaction === 'string' ? msg.reaction : ''
        };
        classifyRemoteVideoStreams(peer);
        notifyStateChange();
      }
    } catch (_err) {
      // Ignore malformed datachannel payload
    }
  };
}

function syncLocalTracksToPeer(peer) {
  if (!peer || !peer.pc) return;
  const pc = peer.pc;
  const lm = state.localMedia;

  const micTrack =
    lm.micOn && lm.micStream ? lm.micStream.getAudioTracks()[0] || null : null;
  if (peer.audioSender) {
    peer.audioSender.replaceTrack(micTrack).catch(() => {});
  } else if (micTrack && lm.micStream) {
    peer.audioSender = pc.addTrack(micTrack, lm.micStream);
  }

  const camTrack =
    lm.camOn && lm.camStream ? lm.camStream.getVideoTracks()[0] || null : null;
  if (peer.camSender) {
    peer.camSender.replaceTrack(camTrack).catch(() => {});
  } else if (camTrack && lm.camStream) {
    peer.camSender = pc.addTrack(camTrack, lm.camStream);
  }

  const screenTrack =
    lm.screenOn && lm.screenStream ? lm.screenStream.getVideoTracks()[0] || null : null;
  if (peer.screenSender) {
    peer.screenSender.replaceTrack(screenTrack).catch(() => {});
  } else if (screenTrack && lm.screenStream) {
    peer.screenSender = pc.addTrack(screenTrack, lm.screenStream);
  }
}

function destroyPeerEntry(remoteUid) {
  const peer = state.peers.get(remoteUid);
  if (!peer) return;
  state.peers.delete(remoteUid);

  try {
    if (peer.dataChannel) {
      peer.dataChannel.onopen = null;
      peer.dataChannel.onclose = null;
      peer.dataChannel.onmessage = null;
      peer.dataChannel.close();
    }
  } catch (_err) {
    // ignore
  }
  try {
    if (peer.pc) {
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.ondatachannel = null;
      peer.pc.onnegotiationneeded = null;
      peer.pc.onconnectionstatechange = null;
      peer.pc.oniceconnectionstatechange = null;
      peer.pc.close();
    }
  } catch (_err) {
    // ignore
  }
  peer.remoteAudioStream = null;
  peer.remoteCamStream = null;
  peer.remoteScreenStream = null;
  peer.remoteVideoTracks.clear();
  peer.pendingCandidates = [];
}

async function negotiatePeer(peer) {
  if (!peer || !peer.pc || peer.makingOffer) return;
  const meetingId = state.meeting && state.meeting.id;
  if (!meetingId || state.activeMeetingRoomId !== meetingId || !state.isInRoom || state.isCompleted) {
    return;
  }

  peer.makingOffer = true;
  try {
    await peer.pc.setLocalDescription();
    if (!peer.pc || !peer.pc.localDescription) return;
    await sendSignalSafe(peer, 'offer', {
      type: 'offer',
      sdp: peer.pc.localDescription.sdp
    });
  } catch (err) {
    console.warn(`[TaskFlow WebRTC] Renegotiation warning with ${peer.remoteUid}:`, err);
  } finally {
    peer.makingOffer = false;
  }
}

function ensurePeerEntry(remoteUid, initiateOffer = false) {
  const existing = state.peers.get(remoteUid);
  if (existing) {
    if (initiateOffer && !existing.initiated && existing.pc && !existing.makingOffer) {
      existing.initiated = true;
      if (!existing.dataChannel) {
        bindDataChannel(existing, existing.pc.createDataChannel('taskflow-room'));
      }
      negotiatePeer(existing);
    }
    return existing;
  }

  const myUid = getMyUid();
  if (!myUid || !remoteUid || remoteUid === myUid) return null;

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const peer = {
    remoteUid,
    callId: makePairCallId(myUid, remoteUid),
    pc,
    dataChannel: null,
    remoteAudioStream: new MediaStream(),
    remoteCamStream: null,
    remoteScreenStream: null,
    remoteVideoTracks: new Map(),
    pendingCandidates: [],
    makingOffer: false,
    ignoreOffer: false,
    isSettingRemoteAnswerPending: false,
    polite: myUid > remoteUid,
    initiated: Boolean(initiateOffer),
    signalSeq: 0,
    audioSender: null,
    camSender: null,
    screenSender: null,
    connectionState: 'connecting',
    remoteStateSynced: false,
    remoteState: {
      micOn: false,
      camOn: false,
      screenOn: false,
      camStreamId: '',
      screenStreamId: '',
      handRaised: false,
      reaction: ''
    }
  };

  state.peers.set(remoteUid, peer);

  pc.ondatachannel = (event) => {
    if (event && event.channel) {
      bindDataChannel(peer, event.channel);
    }
  };

  pc.onicecandidate = (event) => {
    if (!event.candidate || !event.candidate.candidate) return;
    sendSignalSafe(peer, 'ice-candidate', {
      candidate: event.candidate.candidate,
      sdpMid: event.candidate.sdpMid || '',
      sdpMLineIndex:
        typeof event.candidate.sdpMLineIndex === 'number' ? event.candidate.sdpMLineIndex : -1
    }).catch(() => {
      // Non-fatal candidate trickle warning
    });
  };

  pc.ontrack = (event) => {
    const track = event.track;
    if (!track) return;
    const streamId =
      event.streams && event.streams[0] && event.streams[0].id ? event.streams[0].id : '';

    if (track.kind === 'audio') {
      if (!peer.remoteAudioStream.getTracks().some((t) => t.id === track.id)) {
        peer.remoteAudioStream.addTrack(track);
      }
      track.onended = () => {
        peer.remoteAudioStream.removeTrack(track);
        notifyStateChange();
      };
      notifyStateChange();
      return;
    }

    if (track.kind === 'video') {
      peer.remoteVideoTracks.set(track.id, { track, streamId });
      track.onended = () => {
        peer.remoteVideoTracks.delete(track.id);
        classifyRemoteVideoStreams(peer);
        notifyStateChange();
      };
      track.onmute = () => {
        classifyRemoteVideoStreams(peer);
        notifyStateChange();
      };
      track.onunmute = () => {
        classifyRemoteVideoStreams(peer);
        notifyStateChange();
      };
      classifyRemoteVideoStreams(peer);
      notifyStateChange();
    }
  };

  pc.onnegotiationneeded = () => {
    if (peer.pc && state.peers.get(remoteUid) === peer) {
      negotiatePeer(peer);
    }
  };

  const handleStateUpdate = () => {
    if (state.peers.get(remoteUid) !== peer) return;
    const nextConn = pc.connectionState || pc.iceConnectionState || 'connecting';
    peer.connectionState = nextConn;
    if (nextConn === 'connected' || nextConn === 'completed') {
      sendDataChannelState(peer);
    } else if (nextConn === 'failed') {
      if (typeof pc.restartIce === 'function') {
        try {
          pc.restartIce();
        } catch (_err) {
          // ignore
        }
      }
    }
    notifyStateChange();
  };

  pc.onconnectionstatechange = handleStateUpdate;
  pc.oniceconnectionstatechange = handleStateUpdate;

  // Attach any already-active local media tracks
  syncLocalTracksToPeer(peer);

  if (initiateOffer) {
    bindDataChannel(peer, pc.createDataChannel('taskflow-room'));
    negotiatePeer(peer);
  }

  return peer;
}

async function flushPendingCandidates(peer) {
  if (!peer || !peer.pc || !peer.pc.remoteDescription) return;
  const queued = peer.pendingCandidates.splice(0, peer.pendingCandidates.length);
  for (const cand of queued) {
    try {
      await peer.pc.addIceCandidate(
        new RTCIceCandidate({
          candidate: cand.candidate,
          sdpMid: cand.sdpMid || null,
          sdpMLineIndex:
            typeof cand.sdpMLineIndex === 'number' && cand.sdpMLineIndex >= 0
              ? cand.sdpMLineIndex
              : null
        })
      );
    } catch (_err) {
      // Ignore stale candidate
    }
  }
}

async function handleIncomingSignals(signals) {
  const meetingId = state.meeting && state.meeting.id;
  const myUid = getMyUid();
  if (!meetingId || !myUid || !state.isInRoom || state.isCompleted) return;

  for (const sig of signals) {
    if (!sig || !sig.id || state.processedSignalIds.has(sig.id)) continue;
    state.processedSignalIds.add(sig.id);

    if (sig.meetingId && sig.meetingId !== meetingId) continue;
    if (sig.senderId === myUid || sig.recipientId !== myUid) continue;
    if (!isUserCurrentlyActiveInRoom(sig.senderId)) continue;

    const sigTs = sig.createdAt ? new Date(sig.createdAt).getTime() : Date.now();
    if (sig.type === 'offer' && sigTs > 0 && Date.now() - sigTs > STALE_OFFER_MS) {
      continue;
    }

    if (sig.type === 'hangup' || sig.type === 'reject') {
      destroyPeerEntry(sig.senderId);
      notifyStateChange();
      continue;
    }

    const peer = ensurePeerEntry(sig.senderId, false);
    if (!peer || !peer.pc) continue;

    if (sig.type === 'offer' || sig.type === 'answer') {
      const description = {
        type: sig.type,
        sdp: sig.payload && sig.payload.sdp ? sig.payload.sdp : ''
      };
      if (!description.sdp) continue;

      const readyForOffer =
        !peer.makingOffer &&
        (peer.pc.signalingState === 'stable' || peer.isSettingRemoteAnswerPending);
      const offerCollision = sig.type === 'offer' && !readyForOffer;

      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) {
        continue;
      }

      try {
        peer.isSettingRemoteAnswerPending = sig.type === 'answer';
        await peer.pc.setRemoteDescription(new RTCSessionDescription(description));
        peer.isSettingRemoteAnswerPending = false;
        await flushPendingCandidates(peer);

        if (sig.type === 'offer') {
          await peer.pc.setLocalDescription();
          if (peer.pc.localDescription) {
            await sendSignalSafe(peer, 'answer', {
              type: 'answer',
              sdp: peer.pc.localDescription.sdp
            });
          }
        }
      } catch (err) {
        peer.isSettingRemoteAnswerPending = false;
        console.warn(`[TaskFlow WebRTC] Signaling handshake error with ${sig.senderId}:`, err);
      }
      continue;
    }

    if (sig.type === 'ice-candidate') {
      const cand = sig.payload || {};
      if (cand.candidate) {
        if (peer.pc.remoteDescription) {
          try {
            await peer.pc.addIceCandidate(
              new RTCIceCandidate({
                candidate: cand.candidate,
                sdpMid: cand.sdpMid || null,
                sdpMLineIndex:
                  typeof cand.sdpMLineIndex === 'number' && cand.sdpMLineIndex >= 0
                    ? cand.sdpMLineIndex
                    : null
              })
            );
          } catch (_err) {
            // Ignore stale candidate unless not ignoring
          }
        } else {
          peer.pendingCandidates.push(cand);
        }
      }
    }

    API.deleteMeetingSignal(meetingId, sig.id).catch(() => {});
  }
}

function reconcileMeshPeers() {
  const myUid = getMyUid();
  if (!myUid || !state.isInRoom || state.isCompleted) {
    Array.from(state.peers.keys()).forEach((uid) => destroyPeerEntry(uid));
    return;
  }

  const otherActive = getOtherActiveUids();
  const activeSet = new Set(otherActive);

  // Remove peers who left activeParticipantIds
  Array.from(state.peers.keys()).forEach((uid) => {
    if (!activeSet.has(uid)) {
      destroyPeerEntry(uid);
    }
  });

  // Ensure connections for active peers: impolite peer (myUid < remoteUid) initiates
  otherActive.forEach((remoteUid) => {
    const shouldInitiate = myUid < remoteUid;
    if (shouldInitiate) {
      ensurePeerEntry(remoteUid, true);
    }
  });
}

function syncSignalSubscription() {
  const shouldListen = Boolean(
    state.activeMeetingRoomId &&
      state.meeting &&
      state.meeting.id &&
      state.meeting.id === state.activeMeetingRoomId &&
      state.session &&
      state.session.uid &&
      state.isInRoom &&
      !state.isCompleted
  );

  const targetMeetingId = shouldListen ? state.meeting.id : null;
  const targetUid = shouldListen ? state.session.uid : null;

  if (
    state.subscribedMeetingId === targetMeetingId &&
    state.subscribedUid === targetUid
  ) {
    return;
  }

  if (state.signalsUnsub) {
    state.signalsUnsub();
    state.signalsUnsub = null;
  }
  state.subscribedMeetingId = targetMeetingId;
  state.subscribedUid = targetUid;

  if (shouldListen) {
    state.signalsUnsub = API.subscribeMeetingSignals(
      targetMeetingId,
      targetUid,
      (signals) => {
        if (state.subscribedMeetingId !== targetMeetingId || state.subscribedUid !== targetUid) {
          return;
        }
        handleIncomingSignals(signals);
      },
      (err) => {
        console.warn('[TaskFlow WebRTC] Signal listener warning:', err);
      }
    );
  }
}

export function setOnStateChange(callback) {
  state.onStateChange = typeof callback === 'function' ? callback : null;
}

export function setLocalMedia(mediaPatch = {}) {
  state.localMedia = {
    ...state.localMedia,
    ...mediaPatch
  };
  state.peers.forEach((peer) => {
    syncLocalTracksToPeer(peer);
    sendDataChannelState(peer);
  });
}

export function getPeerStates() {
  const result = {};
  state.peers.forEach((peer, uid) => {
    const rs = peer.remoteState;
    const hasLiveCam = Boolean(
      peer.remoteCamStream &&
        peer.remoteCamStream.getVideoTracks().some((t) => t.readyState === 'live')
    );
    const hasLiveScreen = Boolean(
      peer.remoteScreenStream &&
        peer.remoteScreenStream.getVideoTracks().some((t) => t.readyState === 'live')
    );
    const hasLiveAudio = Boolean(
      peer.remoteAudioStream &&
        peer.remoteAudioStream.getAudioTracks().some((t) => t.readyState === 'live')
    );

    result[uid] = {
      uid,
      connectionState: peer.connectionState || 'connecting',
      connected: peer.connectionState === 'connected' || peer.connectionState === 'completed',
      micOn: peer.remoteStateSynced ? Boolean(rs.micOn) : hasLiveAudio,
      camOn: peer.remoteStateSynced ? Boolean(rs.camOn && hasLiveCam) : hasLiveCam,
      screenOn: peer.remoteStateSynced ? Boolean(rs.screenOn && hasLiveScreen) : hasLiveScreen,
      handRaised: Boolean(rs.handRaised),
      reaction: rs.reaction || '',
      audioStream: hasLiveAudio ? peer.remoteAudioStream : null,
      camStream: hasLiveCam ? peer.remoteCamStream : null,
      screenStream: hasLiveScreen ? peer.remoteScreenStream : null
    };
  });
  return result;
}

export function syncRoomContext(context) {
  const nextActiveId = (context && context.activeMeetingRoomId) || null;
  const nextToken =
    context && typeof context.roomSessionToken === 'number'
      ? context.roomSessionToken
      : state.roomSessionToken;
  const nextMeeting = (context && context.meeting) || null;

  if (!nextActiveId || !nextMeeting || nextMeeting.id !== nextActiveId) {
    cleanup({ triggerEvent: 'syncRoomContext:no-active-room' });
    return;
  }

  const prevMeetingId = state.activeMeetingRoomId;
  state.activeMeetingRoomId = nextActiveId;
  state.roomSessionToken = nextToken;
  state.meeting = nextMeeting;
  state.participants = (context && context.participants) || [];
  state.session = (context && context.session) || null;
  state.isCompleted = Boolean(context && context.isCompleted);
  state.isInRoom = Boolean(context && context.isInRoom);

  if (prevMeetingId && prevMeetingId !== nextActiveId) {
    Array.from(state.peers.keys()).forEach((uid) => destroyPeerEntry(uid));
    state.processedSignalIds.clear();
  }

  syncSignalSubscription();
  reconcileMeshPeers();
  notifyStateChange();
}

export async function hangupActiveCall(options = {}) {
  const isExplicit = options && options.isExplicitUserAction === true;
  const hasActiveRoom = Boolean(
    state.activeMeetingRoomId &&
      state.meeting &&
      state.activeMeetingRoomId === state.meeting.id
  );
  const meetingId = state.meeting && state.meeting.id;
  const myUid = getMyUid();
  const reason = (options && options.reason) || 'left-room';

  if (isExplicit && hasActiveRoom && meetingId && myUid) {
    const notifyPromises = [];
    state.peers.forEach((peer) => {
      notifyPromises.push(sendSignalSafe(peer, 'hangup', { reason }).catch(() => {}));
    });
    await Promise.all(notifyPromises);
    API.cleanupMeetingSignalsForUser(meetingId, myUid).catch(() => {});
  }

  Array.from(state.peers.keys()).forEach((uid) => destroyPeerEntry(uid));
  notifyStateChange();
}

export function cleanup() {
  if (state.isCleaningUp) return;
  const hasAnythingActive = Boolean(
    state.activeMeetingRoomId ||
      state.meeting ||
      state.signalsUnsub ||
      state.peers.size > 0
  );
  if (!hasAnythingActive) return;

  state.isCleaningUp = true;
  try {
    Array.from(state.peers.keys()).forEach((uid) => destroyPeerEntry(uid));
    if (state.signalsUnsub) {
      state.signalsUnsub();
      state.signalsUnsub = null;
    }
    state.subscribedMeetingId = null;
    state.subscribedUid = null;
    state.activeMeetingRoomId = null;
    state.roomSessionToken += 1;
    state.meeting = null;
    state.participants = [];
    state.session = null;
    state.isInRoom = false;
    state.isCompleted = false;
    state.processedSignalIds.clear();
    state.localMedia = {
      micStream: null,
      camStream: null,
      screenStream: null,
      micOn: false,
      camOn: false,
      screenOn: false,
      handRaised: false,
      reaction: ''
    };
  } finally {
    state.isCleaningUp = false;
  }
}

window.addEventListener('beforeunload', () => {
  cleanup({ triggerEvent: 'window:beforeunload' });
});
window.addEventListener('pagehide', () => {
  cleanup({ triggerEvent: 'window:pagehide' });
});

export const WebRTC = {
  syncRoomContext,
  setLocalMedia,
  broadcastLocalState,
  getPeerStates,
  setOnStateChange,
  hangupActiveCall,
  cleanup
};

window.CTM = window.CTM || {};
window.CTM.WebRTC = WebRTC;
