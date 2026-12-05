import { hexToBytes } from '@noble/hashes/utils';
import { RTCPeerConnection } from 'react-native-webrtc';
import type { RemoteClientTransport, RemoteFetchResponse, WebSocketLike } from '@pidesktop/shared/remoteClient';
import {
  createWebRtcFrames,
  gatherWebRtcCandidates,
  WEBRTC_CHANNEL_LABEL,
  WEBRTC_CONNECT_TIMEOUT_MS,
  WEBRTC_JOIN_TOKEN_CONTEXT,
  WEBRTC_ICE_PROTOCOL,
  WEBRTC_MAX_ICE_CANDIDATES,
  WEBRTC_KEY_PATTERN,
  WEBRTC_SIGNATURE_PATTERN,
  normalizeWebRtcIceCandidate,
  webRtcCandidateProofInput,
  webRtcCandidateUsernameFragment,
  webRtcIceUsernameFragment,
  webRtcNegotiationProofInput,
  webRtcPathFromStats,
  webRtcRestartProofInput,
  webRtcSignalProofInput,
  type IceGatheringPeer,
  type RtcDataChannel,
  type RtcIceServer,
  type RemoteWebRtcRoute,
  type WebRtcFrame,
  type WebRtcIceCandidate,
} from '@pidesktop/shared/remoteWebRtc';
import { createWebRtcClientProof, verifyWebRtcHostSignature } from './webRtcIdentity';
import { decodeWebRtcFrame, WEBRTC_FRAME_ENCODING } from '@pidesktop/shared/remoteWebRtcCompression';

const ICE_RECOVERY_TIMEOUT_MS = 25_000;
const ICE_RESTART_SIGNAL_TIMEOUT_MS = 4_000;
const ICE_RESTART_ANSWER_TIMEOUT_MS = 6_000;
const PATH_REFRESH_INTERVAL_MS = 5_000;
const PATH_REFRESH_TIMEOUT_MS = 500;
type MobileIcePeer = RTCPeerConnection & IceGatheringPeer & {
  addEventListener(type: 'connectionstatechange' | 'iceconnectionstatechange', listener: () => void): void;
  addEventListener(type: 'icecandidate', listener: (event: { candidate?: { toJSON(): unknown } | null }) => void): void;
};
const activeRecoveries = new Set<{ restart(): Promise<boolean> | undefined; recovering(): boolean }>();

/** Only established, negotiated transports participate; legacy routes use the supervisor. */
export async function recoverMobileWebRtcConnections(): Promise<boolean> {
  const attempts = [...activeRecoveries].map((item) => item.restart()).filter((item) => item !== undefined);
  if (attempts.length === 0) return false;
  await Promise.all(attempts);
  return true;
}

export function isMobileWebRtcRecovering(): boolean {
  return [...activeRecoveries].some((item) => item.recovering());
}

export function createMobileWebRtcTransport(route: RemoteWebRtcRoute | undefined): RemoteClientTransport {
  const diagnosticsEnabled = process.env.EXPO_PUBLIC_REMOTE_DIAGNOSTICS === '1';
  const startedAt = Date.now();
  let receivedChars = 0;
  let firstMessage = true;
  const trace = (stage: string, size?: number) => {
    if (!diagnosticsEnabled) return;
    const data = JSON.stringify({ stage, startedAt, elapsedMs: Date.now() - startedAt, receivedChars, ...(size === undefined ? {} : { size }) });
    console.info('PiRemoteTiming', data);
    // The diagnostic build can report numeric timings over an explicit USB
    // loopback forward; no service addresses, credentials, or content are sent.
    if (process.env.EXPO_PUBLIC_REMOTE_DIAGNOSTICS_URL === 'http://127.0.0.1:19375') {
      void globalThis.fetch('http://127.0.0.1:19375', { method: 'POST', headers: { 'content-type': 'application/json' }, body: data }).catch(() => {});
    }
  };
  let signaling: WebSocket | undefined;
  let peer: MobileIcePeer | undefined;
  let frames: ReturnType<typeof createWebRtcFrames> | undefined;
  let connection: Promise<void> | undefined;
  let socket: WebSocketLike | undefined;
  let socketState = 0;
  let lastReceiveProgressAt: number | undefined;
  let disposed = false;
  let requestId = 0;
  let connectionFailure: ((error: Error) => void) | undefined;
  let webRtcPath: 'direct' | 'relay' | undefined;
  let pathTimer: ReturnType<typeof setInterval> | undefined;
  let recoveryUntil: number | undefined;
  let recoveryGeneration = 0;
  let restart: (() => Promise<boolean> | undefined) | undefined;
  let cancelRecovery: (() => void) | undefined;
  const recovery = { restart: () => restart?.(), recovering: () => recoveryUntil !== undefined && recoveryUntil > Date.now() };
  const pending = new Map<number, (frame: Extract<WebRtcFrame, { kind: 'response' }> | Error) => void>();

  function closeSocket(code?: number, reason?: string): void {
    if (socketState === 3) return;
    socketState = 3;
    socket?.onclose?.({ code, reason });
  }

  function dispose(error = new Error('WebRTC connection closed')): void {
    if (disposed) return;
    trace('closed');
    disposed = true;
    clearInterval(pathTimer);
    webRtcPath = undefined;
    activeRecoveries.delete(recovery);
    cancelRecovery?.();
    connectionFailure?.(error);
    signaling?.close();
    frames?.close();
    peer?.close();
    for (const finish of pending.values()) finish(error);
    pending.clear();
    closeSocket(4000, error.message);
  }

  function onFrame(frame: WebRtcFrame): void {
    switch (frame.kind) {
      case 'response':
        if (typeof frame.body === 'string') trace('http-response', frame.body.length);
        if (typeof frame.body === 'string') pending.get(frame.id)?.(frame);
        break;
      case 'opened':
        trace('session-open');
        if (socketState !== 0) break;
        socketState = 1;
        socket?.onopen?.({});
        break;
      case 'message':
        if (firstMessage && typeof frame.data === 'string') {
          firstMessage = false;
          trace('session-first-message', frame.data.length);
          if (diagnosticsEnabled) {
            try {
              const snapshot = JSON.parse(frame.data).snapshot;
              if (snapshot && Array.isArray(snapshot.messages)) {
                trace('snapshot-message-count', snapshot.messages.length);
                trace('snapshot-attachment-chars', snapshot.messages.reduce((sum: number, message: { attachments?: { data?: string; text?: string }[] }) => sum + (message.attachments ?? []).reduce((total, attachment) => total + (attachment.data?.length ?? attachment.text?.length ?? 0), 0), 0));
                trace('snapshot-text-chars', snapshot.messages.reduce((sum: number, message: { text?: string; thinking?: string }) => sum + (message.text?.length ?? 0) + (message.thinking?.length ?? 0), 0));
                trace('snapshot-max-message-chars', snapshot.messages.reduce((largest: number, message: { text?: string; thinking?: string }) => Math.max(largest, (message.text?.length ?? 0) + (message.thinking?.length ?? 0)), 0));
                trace('snapshot-activity-chars', JSON.stringify(snapshot.activities ?? []).length);
                trace('snapshot-activity-count', snapshot.activities?.length ?? 0);
              }
            } catch { /* Diagnostics must not affect message delivery. */ }
          }
        }
        if (socketState === 1 && typeof frame.data === 'string') socket?.onmessage?.({ data: frame.data });
        break;
      case 'close':
        closeSocket(frame.code, frame.reason);
        dispose();
        break;
    }
  }

  function connect(): Promise<void> {
    if (connection) return connection;
    trace('connect');
    if (!route?.key || !WEBRTC_KEY_PATTERN.test(route.key) || !WEBRTC_KEY_PATTERN.test(route.hostPublicKey)) {
      return Promise.reject(new Error('WebRTC desktop identity missing. Pair with the desktop again.'));
    }
    const { room, signalingUrl, hostPublicKey } = route;
    const key = hexToBytes(route.key);
    connection = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => dispose(new Error('WebRTC connection timed out')), WEBRTC_CONNECT_TIMEOUT_MS);
      connectionFailure = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      let attempt: string | undefined;
      let offerProof: string | undefined;
      let answerReceived = false;
      let answerApplied = false;
      let trickle = false;
      let generation = 0;
      let waitingRestartReady = false;
      let channelOpened = false;
      let offerSent = false;
      let localFragment: string | undefined;
      let remoteFragment: string | undefined;
      let localSequence = 0;
      let remoteSequence = 0;
      let localEnded = false;
      let localGatheringStarted = false;
      let localGatheringComplete = false;
      let settingLocalDescription = false;
      let remoteEnded = false;
      let localCandidates: Array<{ candidate: WebRtcIceCandidate; fragment?: string }> = [];
      let remoteCandidates: Array<WebRtcIceCandidate | null> = [];
      let restartRequestGeneration = -1;
      let restartTimer: ReturnType<typeof setTimeout> | undefined;
      let restartSignalTimer: ReturnType<typeof setTimeout> | undefined;
      let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
      let recoveryPromise: Promise<boolean> | undefined;
      let resolveRecovery: ((success: boolean) => void) | undefined;
      let recoveryConnected = false;
      let restartStarted = false;
      let restartReason: 'network' | 'state' | 'desktop' = 'state';
      let restartTimes: number[] = [];
      let recoveryProbeId: number | undefined;
      let pathEpoch = 0;
      let pathRead: Promise<void> | undefined;
      const relay = new WebSocket(signalingUrl);
      signaling = relay;

      const clearRestartSignalTimer = () => {
        clearTimeout(restartSignalTimer);
        restartSignalTimer = undefined;
      };

      const finishRecovery = (success: boolean) => {
        clearTimeout(restartTimer);
        clearRestartSignalTimer();
        clearTimeout(recoveryTimer);
        restartTimer = undefined;
        recoveryTimer = undefined;
        recoveryUntil = undefined;
        if (recoveryProbeId !== undefined) pending.delete(recoveryProbeId);
        recoveryProbeId = undefined;
        restartStarted = false;
        const finish = resolveRecovery;
        resolveRecovery = undefined;
        recoveryPromise = undefined;
        finish?.(success);
        if (success) void updatePath();
      };
      cancelRecovery = () => finishRecovery(false);

      const invalidatePath = () => {
        pathEpoch += 1;
        webRtcPath = undefined;
      };
      const updatePath = (): Promise<void> => {
        if (pathRead) return pathRead;
        if (disposed || !peer || recoveryUntil !== undefined ||
            (peer.iceConnectionState !== 'connected' && peer.iceConnectionState !== 'completed')) return Promise.resolve();
        const current = generation;
        const epoch = pathEpoch;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        // Native stats can arrive late or hang. Bound each sample, and never let
        // an old direct result authorize a handoff after a network change.
        pathRead = Promise.race([
          peer.getStats().then(webRtcPathFromStats),
          new Promise<undefined>((done) => { timeout = setTimeout(() => done(undefined), PATH_REFRESH_TIMEOUT_MS); }),
        ]).catch(() => undefined).then((path) => {
          if (!disposed && current === generation && epoch === pathEpoch && recoveryUntil === undefined) webRtcPath = path;
        }).finally(() => {
          clearTimeout(timeout);
          pathRead = undefined;
        });
        return pathRead;
      };

      const finishConnectedRecovery = () => {
        if (recoveryPromise && restartStarted && !waitingRestartReady && answerApplied && recoveryConnected) {
          trace('ice-recovered', generation);
          finishRecovery(true);
        }
      };

      const scheduleRestart = (reason: 'network' | 'state' | 'desktop'): Promise<boolean> | undefined => {
        if (disposed || !trickle || !channelOpened || !peer || !attempt) return undefined;
        if (recoveryPromise) {
          if (reason !== 'state') restartReason = reason;
          return recoveryPromise;
        }
        if (relay.readyState !== 1 || !answerApplied) {
          dispose(new Error('WebRTC recovery requires a new signaling connection'));
          return Promise.resolve(false);
        }
        restartReason = reason;
        invalidatePath();
        recoveryConnected = false;
        recoveryGeneration += 1;
        recoveryUntil = Date.now() + ICE_RECOVERY_TIMEOUT_MS;
        recoveryPromise = new Promise<boolean>((done) => { resolveRecovery = done; });
        const result = recoveryPromise;
        recoveryTimer = setTimeout(() => dispose(new Error('WebRTC ICE recovery timed out')), ICE_RECOVERY_TIMEOUT_MS);
        // A short disconnected state often heals on its own. Real network changes
        // still negotiate fresh candidates even if the old route remains usable.
        restartTimer = setTimeout(() => {
          restartTimer = undefined;
          if (disposed || !peer) return;
          if (restartReason === 'state' && (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed')) {
            finishRecovery(true);
            return;
          }
          const now = Date.now();
          restartTimes = restartTimes.filter((time) => now - time < 60_000);
          if (restartTimes.length >= 3 || relay.readyState !== 1) {
            dispose(new Error('WebRTC ICE recovery requires reconnecting'));
            return;
          }
          restartTimes.push(now);
          restartStarted = true;
          generation += 1;
          waitingRestartReady = true;
          answerReceived = false;
          answerApplied = false;
          offerSent = false;
          localCandidates = [];
          remoteCandidates = [];
          trace('ice-restart', generation);
          try {
            relay.send(JSON.stringify({ type: 'restart', attempt, generation }));
            // A half-open signaling socket on a vanished interface (e.g. Wi-Fi -> 4G)
            // may stay OPEN without erroring. Fail fast so the reconnect supervisor
            // can open a fresh connection or promote to LAN instead of waiting 25s.
            clearRestartSignalTimer();
            restartSignalTimer = setTimeout(
              () => dispose(new Error('WebRTC signaling restart timed out')),
              ICE_RESTART_SIGNAL_TIMEOUT_MS,
            );
          } catch { dispose(new Error('WebRTC signaling connection failed')); }
        }, reason === 'state' ? 1_500 : 300);
        return result;
      };
      restart = () => scheduleRestart('network');

      const sendCandidate = (candidate: WebRtcIceCandidate | null) => {
        if (!trickle || !offerSent || !offerProof || !attempt || disposed || localEnded) return;
        // Reserve the last slot for end-of-candidates. Ignore excess native
        // candidates instead of growing the signal queue without a bound.
        if (localSequence >= WEBRTC_MAX_ICE_CANDIDATES - (candidate === null ? 0 : 1)) return;
        const sequence = localSequence++;
        localEnded = candidate === null;
        const proof = createWebRtcClientProof(key, webRtcCandidateProofInput('mobile', room, attempt, generation, sequence, candidate, offerProof));
        if (relay.readyState !== 1) return;
        try { relay.send(JSON.stringify({ type: 'candidate', attempt, generation, sequence, candidate, proof })); }
        catch {
          if (!channelOpened || recoveryPromise) dispose(new Error('WebRTC signaling connection failed'));
          else relay.close();
        }
      };

      const flushLocalCandidates = () => {
        const candidates = localCandidates;
        localCandidates = [];
        for (const item of candidates) {
          if (item.fragment && localFragment && item.fragment !== localFragment) continue;
          sendCandidate(item.candidate);
        }
        if (localGatheringComplete) sendCandidate(null);
      };

      const probeRecoveredChannel = () => {
        if (!recoveryPromise || !frames || recoveryProbeId !== undefined) return;
        const current = generation;
        const id = ++requestId;
        recoveryProbeId = id;
        pending.set(id, (response) => {
          pending.delete(id);
          if (recoveryProbeId === id) recoveryProbeId = undefined;
          if (disposed || current !== generation || response instanceof Error) return;
          // A healthy same-network restart need not emit another ICE connected
          // event. An actual round trip proves that the existing channel works.
          recoveryConnected = true;
          finishConnectedRecovery();
        });
        frames.send({ kind: 'http', id, method: 'GET', path: '/.well-known/pidesktop/environment', acceptEncoding: WEBRTC_FRAME_ENCODING });
      };

      const applyRemoteCandidates = async () => {
        if (!answerApplied || !peer) return;
        const current = generation;
        while (remoteCandidates.length > 0 && !disposed && current === generation) {
          const candidate = remoteCandidates.shift()!;
          const fragment = candidate && webRtcCandidateUsernameFragment(candidate);
          if (fragment && remoteFragment && fragment !== remoteFragment) continue;
          // react-native-webrtc currently treats null as a no-op. Retain the
          // authenticated protocol marker and ordering for newer native versions.
          // One rejected candidate (e.g. mDNS .local or unavailable IP family)
          // must not tear down the peer while other candidates can still connect.
          try {
            await peer.addIceCandidate(candidate);
          } catch {
            if (disposed || current !== generation) return;
          }
        }
      };

      const createOffer = async (iceRestart: boolean) => {
        if (!peer || !attempt) return;
        const pc = peer;
        const current = generation;
        localSequence = 0;
        remoteSequence = 0;
        localEnded = false;
        localGatheringStarted = false;
        localGatheringComplete = false;
        remoteEnded = false;
        localFragment = undefined;
        remoteFragment = undefined;
        localCandidates = [];
        remoteCandidates = [];
        offerSent = false;
        const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : {});
        if (disposed || current !== generation) return;
        // createOffer does not start gathering. Any native candidates delivered
        // while it was pending belong to the previous local description.
        localCandidates = [];
        localFragment = webRtcIceUsernameFragment(offer.sdp ?? '');
        settingLocalDescription = true;
        try {
          await pc.setLocalDescription(offer);
        } finally {
          settingLocalDescription = false;
        }
        if (disposed || current !== generation) return;
        trace('gather-start');
        if (!trickle) {
          await gatherWebRtcCandidates(pc);
          trace('gather-end');
        }
        if (disposed || current !== generation) return;
        const sdp = trickle ? offer.sdp : pc.localDescription?.sdp;
        if (!sdp) throw new Error('WebRTC offer unavailable');
        offerProof = createWebRtcClientProof(key, trickle
          ? webRtcNegotiationProofInput('offer', room, attempt, generation, sdp)
          : webRtcSignalProofInput('offer', room, attempt, sdp));
        relay.send(JSON.stringify({ type: 'offer', attempt, ...(trickle ? { generation } : {}), sdp, proof: offerProof }));
        offerSent = true;
        if (trickle) flushLocalCandidates();
      };

      relay.onopen = () => {
        trace('signaling-open');
        relay.send(JSON.stringify({ type: 'join', room, iceProtocol: WEBRTC_ICE_PROTOCOL, joinToken: createWebRtcClientProof(key, WEBRTC_JOIN_TOKEN_CONTEXT) }));
      };
      relay.onerror = () => {
        if (!channelOpened || recoveryPromise) dispose(new Error('WebRTC signaling connection failed'));
        else relay.close();
      };
      relay.onclose = (event) => {
        if ((!trickle && !answerReceived) || (trickle && (!channelOpened || recoveryPromise))) {
          dispose(new Error(`WebRTC signaling was disconnected (${event.code})`));
        }
      };
      // Native SDP setters are async. Serialize incoming SDP and candidates so
      // a candidate cannot race ahead of its authenticated remote description.
      let incoming = Promise.resolve();
      relay.onmessage = (event) => {
        incoming = incoming.then(async () => {
          if (disposed || typeof event.data !== 'string') return;
          const msg = JSON.parse(event.data);
          if (msg.type === 'error') throw new Error('WebRTC signaling rejected the connection');
          if (msg.type === 'joined' && !peer && typeof msg.attempt === 'string') {
            if (!Array.isArray(msg.iceServers)) throw new Error('Invalid WebRTC ICE servers');
            trace('joined');
            attempt = msg.attempt;
            trickle = msg.iceProtocol === WEBRTC_ICE_PROTOCOL;
            const pc = new RTCPeerConnection({ iceServers: msg.iceServers as RtcIceServer[] }) as MobileIcePeer;
            peer = pc;
            const onConnectionChange = () => {
              if (disposed) return;
              if (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') invalidatePath();
              if (pc.connectionState === 'closed' || pc.iceConnectionState === 'closed') {
                dispose(new Error(`WebRTC peer connection ${pc.connectionState}`));
              } else if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
                if (recoveryPromise && restartStarted && answerApplied) {
                  dispose(new Error('WebRTC ICE recovery failed'));
                } else if (!scheduleRestart('state')) {
                  dispose(new Error('WebRTC peer connection failed'));
                }
              } else if (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected') {
                recoveryConnected = false;
                scheduleRestart('state');
              } else if (pc.iceConnectionState === 'checking') {
                recoveryConnected = false;
              } else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
                if (restartStarted && !waitingRestartReady) recoveryConnected = true;
                finishConnectedRecovery();
                void updatePath();
              }
            };
            pc.addEventListener('connectionstatechange', onConnectionChange);
            pc.addEventListener('iceconnectionstatechange', onConnectionChange);
            pc.addEventListener('icegatheringstatechange', () => {
              if (disposed || !trickle || waitingRestartReady || !localFragment) return;
              if (
                pc.iceGatheringState === 'gathering' &&
                (settingLocalDescription || webRtcIceUsernameFragment(pc.localDescription?.sdp ?? '') === localFragment)
              ) {
                localGatheringStarted = true;
              }
            });
            pc.addEventListener('icecandidate', (event) => {
              if (disposed || !trickle || waitingRestartReady) return;
              const candidate = normalizeWebRtcIceCandidate(event.candidate?.toJSON() ?? null);
              if (candidate === undefined) return;
              if (candidate === null) {
                if (
                  localGatheringStarted &&
                  pc.iceGatheringState === 'complete' &&
                  (settingLocalDescription || webRtcIceUsernameFragment(pc.localDescription?.sdp ?? '') === localFragment)
                ) {
                  localGatheringComplete = true;
                  if (offerSent) sendCandidate(null);
                }
                return;
              }
              const fragment = webRtcCandidateUsernameFragment(candidate) ?? webRtcIceUsernameFragment(pc.localDescription?.sdp ?? '');
              if (localFragment && fragment && localFragment !== fragment) return;
              if (localFragment && fragment === localFragment) localGatheringStarted = true;
              if (!offerSent) {
                if (localCandidates.length < WEBRTC_MAX_ICE_CANDIDATES - 1) localCandidates.push({ candidate, fragment });
              } else {
                sendCandidate(candidate);
              }
            });
            const dataChannel = pc.createDataChannel(WEBRTC_CHANNEL_LABEL) as unknown as RtcDataChannel;
            if (diagnosticsEnabled) dataChannel.addEventListener('message', ({ data }) => { if (typeof data === 'string') receivedChars += data.length; });
            frames = createWebRtcFrames(dataChannel, onFrame, dispose, () => {
              if (socketState === 1) lastReceiveProgressAt = Date.now();
              if (restartStarted && answerApplied && (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')) {
                recoveryConnected = true;
                finishConnectedRecovery();
              }
            }, { decode: decodeWebRtcFrame });
            dataChannel.addEventListener('open', () => {
              if (disposed || channelOpened) return;
              channelOpened = true;
              if (trickle) activeRecoveries.add(recovery);
              trace('channel-open');
              clearTimeout(timer);
              // Candidate pairs can change without an ICE restart or a new
              // connection-state event. Keep the promotion decision current.
              pathTimer = setInterval(() => { void updatePath(); }, PATH_REFRESH_INTERVAL_MS);
              void updatePath().then(() => {
                if (disposed) return;
                connectionFailure = undefined;
                resolve();
              });
            });
            await createOffer(false);
          } else if (
            msg.type === 'answer' && !answerReceived && peer && attempt && offerProof && msg.attempt === attempt
          ) {
            if (trickle && Number.isSafeInteger(msg.generation) && msg.generation < generation) return;
            if (trickle && (msg.generation !== generation || waitingRestartReady || !offerSent)) throw new Error('Invalid WebRTC answer generation');
            const { sdp, proof } = msg;
            if (
              typeof sdp !== 'string' || typeof proof !== 'string' || !WEBRTC_SIGNATURE_PATTERN.test(proof) ||
              !verifyWebRtcHostSignature(hostPublicKey, proof, trickle
                ? webRtcNegotiationProofInput('answer', room, attempt, generation, sdp, offerProof)
                : webRtcSignalProofInput('answer', room, attempt, sdp, offerProof))
            ) throw new Error('Could not authenticate the desktop WebRTC connection');
            answerReceived = true;
            clearRestartSignalTimer();
            trace('answer');
            await peer.setRemoteDescription({ type: 'answer', sdp });
            if (disposed) return;
            answerApplied = true;
            remoteFragment = webRtcIceUsernameFragment(sdp);
            await applyRemoteCandidates();
            finishConnectedRecovery();
            probeRecoveredChannel();
            if (!trickle) relay.close();
          } else if (trickle && msg.attempt === attempt && msg.type === 'candidate' && offerProof) {
            if (Number.isSafeInteger(msg.generation) && msg.generation < generation) return;
            if (msg.generation !== generation || !offerSent || waitingRestartReady || msg.sequence !== remoteSequence || remoteEnded || remoteSequence >= WEBRTC_MAX_ICE_CANDIDATES) {
              throw new Error('Invalid WebRTC candidate sequence');
            }
            const candidate = normalizeWebRtcIceCandidate(msg.candidate);
            if (candidate === undefined || typeof msg.proof !== 'string' || !WEBRTC_SIGNATURE_PATTERN.test(msg.proof) ||
              !verifyWebRtcHostSignature(hostPublicKey, msg.proof, webRtcCandidateProofInput('desktop', room, attempt!, generation, remoteSequence, candidate, offerProof))) {
              throw new Error('Could not authenticate the desktop WebRTC candidate');
            }
            remoteSequence += 1;
            remoteEnded = candidate === null;
            remoteCandidates.push(candidate);
            await applyRemoteCandidates();
          } else if (trickle && msg.attempt === attempt && msg.type === 'restart-ready' && waitingRestartReady && peer) {
            if (Number.isSafeInteger(msg.generation) && msg.generation < generation) return;
            if (msg.generation !== generation) throw new Error('Invalid WebRTC restart generation');
            if (!Array.isArray(msg.iceServers)) throw new Error('Invalid WebRTC ICE servers');
            clearRestartSignalTimer();
            restartSignalTimer = setTimeout(
              () => dispose(new Error('WebRTC restart answer timed out')),
              ICE_RESTART_ANSWER_TIMEOUT_MS,
            );
            peer.setConfiguration({ iceServers: msg.iceServers as RtcIceServer[] });
            waitingRestartReady = false;
            await createOffer(true);
          } else if (trickle && msg.attempt === attempt && msg.type === 'restart-request' && offerProof) {
            if (msg.generation !== generation || !answerApplied || restartRequestGeneration === generation) return;
            if (typeof msg.proof !== 'string' || !WEBRTC_SIGNATURE_PATTERN.test(msg.proof) ||
              !verifyWebRtcHostSignature(hostPublicKey, msg.proof, webRtcRestartProofInput(room, attempt!, generation, offerProof))) {
              throw new Error('Could not authenticate the desktop WebRTC restart');
            }
            restartRequestGeneration = generation;
            scheduleRestart('desktop');
          }
        }).catch((error: Error) => dispose(error));
      };
    });
    return connection;
  }

  return {
    async fetch(input, init) {
      if (disposed || init?.signal?.aborted) throw new Error('WebRTC request cancelled');
      await connect();
      if (disposed || init?.signal?.aborted || !frames) throw new Error('WebRTC request cancelled');
      const channel = frames;
      const id = ++requestId;
      return new Promise<RemoteFetchResponse>((resolve, reject) => {
        const abort = () => finish(new Error('WebRTC request cancelled'));
        const finish = (result: Extract<WebRtcFrame, { kind: 'response' }> | Error) => {
          pending.delete(id);
          init?.signal?.removeEventListener('abort', abort);
          if (result instanceof Error) reject(result);
          else resolve({
            ok: result.status >= 200 && result.status < 300,
            status: result.status,
            json: async () => JSON.parse(result.body) as unknown,
          });
        };
        pending.set(id, finish);
        init?.signal?.addEventListener('abort', abort, { once: true });
        channel.send({
          kind: 'http',
          acceptEncoding: WEBRTC_FRAME_ENCODING,
          id,
          path: new URL(input).pathname,
          method: init?.method === 'POST' ? 'POST' : 'GET',
          authorization: init?.headers?.authorization,
          body: init?.body,
        });
      });
    },
    createWebSocket(url) {
      const target = new URL(url);
      if (!frames || disposed || socket) throw new Error('WebRTC connection is not available');
      const channel = frames;
      socket = {
        get readyState() { return socketState; },
        get webRtcPath() { return webRtcPath; },
        get lastReceiveProgressAt() { return lastReceiveProgressAt; },
        get recoveryUntil() { return recoveryUntil; },
        get recoveryGeneration() { return recoveryGeneration; },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send(data) {
          if (socketState !== 1) throw new Error('WebRTC socket is not open');
          channel.send({ kind: 'message', data });
        },
        close() { dispose(); },
      };
      channel.send({ kind: 'open', path: target.pathname + target.search });
      return socket;
    },
    dispose: () => dispose(),
  };
}
