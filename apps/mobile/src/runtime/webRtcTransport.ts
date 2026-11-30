import { hexToBytes } from '@noble/hashes/utils';
import { RTCPeerConnection } from 'react-native-webrtc';
import type { RemoteClientTransport, RemoteFetchResponse, WebSocketLike } from '@pidesktop/shared/remoteClient';
import {
  createWebRtcFrames,
  gatherWebRtcCandidates,
  WEBRTC_CHANNEL_LABEL,
  WEBRTC_CONNECT_TIMEOUT_MS,
  WEBRTC_JOIN_TOKEN_CONTEXT,
  WEBRTC_KEY_PATTERN,
  WEBRTC_SIGNATURE_PATTERN,
  webRtcPathFromStats,
  webRtcSignalProofInput,
  type IceGatheringPeer,
  type RtcDataChannel,
  type RtcIceServer,
  type RemoteWebRtcRoute,
  type WebRtcFrame,
} from '@pidesktop/shared/remoteWebRtc';
import { createWebRtcClientProof, verifyWebRtcHostSignature } from './webRtcIdentity';
import { decodeWebRtcFrame, WEBRTC_FRAME_ENCODING } from '@pidesktop/shared/remoteWebRtcCompression';

export function createMobileWebRtcTransport(route: RemoteWebRtcRoute | undefined): RemoteClientTransport {
  let signaling: WebSocket | undefined;
  let peer: RTCPeerConnection | undefined;
  let frames: ReturnType<typeof createWebRtcFrames> | undefined;
  let connection: Promise<void> | undefined;
  let socket: WebSocketLike | undefined;
  let socketState = 0;
  let lastReceiveProgressAt: number | undefined;
  let disposed = false;
  let requestId = 0;
  let connectionFailure: ((error: Error) => void) | undefined;
  let webRtcPath: 'direct' | 'relay' | undefined;
  const pending = new Map<number, (frame: Extract<WebRtcFrame, { kind: 'response' }> | Error) => void>();

  function closeSocket(code?: number, reason?: string): void {
    if (socketState === 3) return;
    socketState = 3;
    socket?.onclose?.({ code, reason });
  }

  function dispose(error = new Error('WebRTC connection closed')): void {
    if (disposed) return;
    disposed = true;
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
        if (typeof frame.body === 'string') pending.get(frame.id)?.(frame);
        break;
      case 'opened':
        if (socketState !== 0) break;
        socketState = 1;
        socket?.onopen?.({});
        break;
      case 'message':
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
      const relay = new WebSocket(signalingUrl);
      signaling = relay;
      relay.onopen = () => relay.send(JSON.stringify({
        type: 'join', room, joinToken: createWebRtcClientProof(key, WEBRTC_JOIN_TOKEN_CONTEXT),
      }));
      relay.onerror = () => dispose(new Error('WebRTC signaling connection failed'));
      relay.onclose = (event) => {
        if (!answerReceived) dispose(new Error(`WebRTC signaling was disconnected (${event.code})`));
      };
      relay.onmessage = (event) => {
        void (async () => {
          if (disposed || typeof event.data !== 'string') return;
          const msg = JSON.parse(event.data);
          if (msg.type === 'error') throw new Error('WebRTC signaling rejected the connection');
          if (msg.type === 'joined' && !peer && typeof msg.attempt === 'string') {
            attempt = msg.attempt;
            const pc = new RTCPeerConnection({ iceServers: msg.iceServers as RtcIceServer[] }) as RTCPeerConnection & IceGatheringPeer & {
              addEventListener(type: 'connectionstatechange', listener: () => void): void;
            };
            peer = pc;
            pc.addEventListener('connectionstatechange', () => {
              if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
                dispose(new Error(`WebRTC peer connection ${pc.connectionState}`));
              }
            });
            const dataChannel = pc.createDataChannel(WEBRTC_CHANNEL_LABEL) as unknown as RtcDataChannel;
            frames = createWebRtcFrames(dataChannel, onFrame, dispose, () => {
              if (socketState === 1) lastReceiveProgressAt = Date.now();
            }, { decode: decodeWebRtcFrame });
            dataChannel.addEventListener('open', () => {
              clearTimeout(timer);
              connectionFailure = undefined;
              void Promise.race([
                pc.getStats().then(webRtcPathFromStats).catch(() => undefined),
                new Promise<undefined>((resolveStats) => setTimeout(resolveStats, 500)),
              ]).then((path) => {
                webRtcPath = path;
                resolve();
              });
            });
            await pc.setLocalDescription(await pc.createOffer({}));
            await gatherWebRtcCandidates(pc);
            if (disposed) return;
            const sdp = pc.localDescription?.sdp;
            if (!sdp) throw new Error('WebRTC offer unavailable');
            offerProof = createWebRtcClientProof(key, webRtcSignalProofInput('offer', room, attempt!, sdp));
            relay.send(JSON.stringify({ type: 'offer', attempt, sdp, proof: offerProof }));
          } else if (
            msg.type === 'answer' && !answerReceived && peer && attempt && offerProof && msg.attempt === attempt
          ) {
            const { sdp, proof } = msg;
            if (
              typeof sdp !== 'string' || typeof proof !== 'string' || !WEBRTC_SIGNATURE_PATTERN.test(proof) ||
              !verifyWebRtcHostSignature(hostPublicKey, proof, webRtcSignalProofInput('answer', room, attempt, sdp, offerProof))
            ) throw new Error('Could not authenticate the desktop WebRTC connection');
            answerReceived = true;
            await peer.setRemoteDescription({ type: 'answer', sdp });
            relay.close();
          }
        })().catch((error: Error) => dispose(error));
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
