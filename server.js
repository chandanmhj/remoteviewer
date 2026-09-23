const WebSocket = require('ws');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const wss = new WebSocket.Server({ port: PORT });

// deviceId -> { ws, password, connectedViewerId }
const sharers = new Map();

// A simple in-memory rate limiter for connect attempts, keyed by deviceId
// being targeted. Protects the small 4-char password space from brute force.
const failedAttempts = new Map(); // targetId -> { count, lockedUntil }

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 60 * 1000; // 1 minute lockout after too many wrong passwords

function safeSend(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function isLocked(targetId) {
  const entry = failedAttempts.get(targetId);
  if (!entry) return false;
  if (entry.lockedUntil && Date.now() < entry.lockedUntil) return true;
  if (entry.lockedUntil && Date.now() >= entry.lockedUntil) {
    failedAttempts.delete(targetId);
  }
  return false;
}

function recordFailure(targetId) {
  const entry = failedAttempts.get(targetId) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= MAX_ATTEMPTS) {
    entry.lockedUntil = Date.now() + LOCKOUT_MS;
    entry.count = 0;
  }
  failedAttempts.set(targetId, entry);
}

function clearFailures(targetId) {
  failedAttempts.delete(targetId);
}

wss.on('connection', (ws) => {
  ws.role = null;
  ws.deviceId = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      safeSend(ws, { type: 'error', message: 'Malformed message.' });
      return;
    }

    switch (msg.type) {
      // Sharer registers itself so it can be found by ID + password.
      case 'register': {
        const { deviceId, password } = msg;
        if (!deviceId || !password) {
          safeSend(ws, { type: 'error', message: 'deviceId and password are required.' });
          return;
        }
        ws.role = 'sharer';
        ws.deviceId = deviceId;
        sharers.set(deviceId, { ws, password, connectedViewerId: null });
        safeSend(ws, { type: 'registered', deviceId });
        break;
      }

      // Viewer requests to connect to a sharer by ID + password.
      case 'connect-request': {
        const { targetId, password, viewerId } = msg;

        if (isLocked(targetId)) {
          safeSend(ws, { type: 'connect-rejected', reason: 'locked', message: 'Too many attempts. Try again in a minute.' });
          return;
        }

        const target = sharers.get(targetId);
        if (!target) {
          safeSend(ws, { type: 'connect-rejected', reason: 'not-found', message: 'No device is online with that ID.' });
          return;
        }

        if (target.password !== password) {
          recordFailure(targetId);
          safeSend(ws, { type: 'connect-rejected', reason: 'bad-password', message: 'Incorrect password.' });
          return;
        }

        clearFailures(targetId);
        ws.role = 'viewer';
        ws.deviceId = viewerId || crypto.randomUUID();
        ws.targetId = targetId;
        target.connectedViewerId = ws.deviceId;

        // Tell the sharer someone wants to connect (it can also choose to
        // show a confirm/accept prompt client-side before video starts).
        safeSend(target.ws, { type: 'incoming-connection', viewerId: ws.deviceId });
        safeSend(ws, { type: 'connect-accepted', targetId });
        break;
      }

      // Relay WebRTC handshake payloads (SDP offer/answer, ICE candidates)
      // between the matched sharer and viewer. The server never inspects
      // or stores the video/audio itself - it only forwards small JSON blobs.
      case 'signal': {
        const { targetId, payload } = msg;
        let targetWs = null;

        if (ws.role === 'viewer') {
          const target = sharers.get(ws.targetId);
          targetWs = target ? target.ws : null;
        } else if (ws.role === 'sharer') {
          // Sharer relaying back to whichever viewer it's paired with.
          const entry = sharers.get(ws.deviceId);
          if (entry && entry.connectedViewerId === targetId) {
            // Find the viewer's socket among open connections.
            for (const client of wss.clients) {
              if (client.role === 'viewer' && client.deviceId === targetId) {
                targetWs = client;
                break;
              }
            }
          }
        }

        if (targetWs) {
          safeSend(targetWs, { type: 'signal', from: ws.deviceId, payload });
        }
        break;
      }

      case 'disconnect-session': {
        if (ws.role === 'sharer') {
          const entry = sharers.get(ws.deviceId);
          if (entry) entry.connectedViewerId = null;
        }
        break;
      }

      default:
        safeSend(ws, { type: 'error', message: `Unknown message type: ${msg.type}` });
    }
  });

  ws.on('close', () => {
    if (ws.role === 'sharer' && ws.deviceId) {
      sharers.delete(ws.deviceId);
    }
    if (ws.role === 'viewer' && ws.targetId) {
      const target = sharers.get(ws.targetId);
      if (target && target.connectedViewerId === ws.deviceId) {
        target.connectedViewerId = null;
        safeSend(target.ws, { type: 'viewer-disconnected' });
      }
    }
  });
});

console.log(`Signaling server listening on port ${PORT}`);
