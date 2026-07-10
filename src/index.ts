/**
 * VoxelMulti worker
 * ------------------
 * A single Durable Object ("WorldRoom") holds one shared voxel world.
 * - Terrain itself is NOT stored here: both client and server generate the
 *   same base terrain from a deterministic height function (see heightAt()
 *   in client/index.html). Only *edits* (placed/broken blocks) are stored,
 *   which keeps this cheap to run on the free plan.
 * - WebSockets use the Hibernation API, so the Durable Object can go to
 *   sleep between messages instead of burning compute time while idle.
 */

export interface Env {
  WORLD_ROOM: DurableObjectNamespace;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      // Everyone connects to the same named room. To support multiple
      // separate worlds/rooms later, derive the name from a query param
      // instead, e.g. url.searchParams.get('room') ?? 'main-world'.
      const id = env.WORLD_ROOM.idFromName('main-world');
      const stub = env.WORLD_ROOM.get(id);
      return stub.fetch(request);
    }

    return new Response(
      'VoxelMulti worker is running.\nConnect a WebSocket client to /ws\n',
      { headers: { 'content-type': 'text/plain' } }
    );
  },
};

type Attachment = {
  id: string;
  name: string;
  x: number;
  y: number;
  z: number;
  rot: number;
};

export class WorldRoom implements DurableObject {
  state: DurableObjectState;
  env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected websocket', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // acceptWebSocket() (rather than server.accept()) enables hibernation:
    // the DO can be evicted from memory between messages and wake back up.
    this.state.acceptWebSocket(server);

    const initial: Attachment = {
      id: crypto.randomUUID(),
      name: 'Guest',
      x: 0,
      y: 12,
      z: 0,
      rot: 0,
    };
    server.serializeAttachment(initial);

    return new Response(null, { status: 101, webSocket: client });
  }

  private getAttachment(ws: WebSocket): Attachment {
    return (
      (ws.deserializeAttachment() as Attachment | null) ?? {
        id: crypto.randomUUID(),
        name: 'Guest',
        x: 0,
        y: 12,
        z: 0,
        rot: 0,
      }
    );
  }

  private listOtherPlayers(excludeId: string): Attachment[] {
    const out: Attachment[] = [];
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a && a.id !== excludeId) out.push(a);
    }
    return out;
  }

  private send(ws: WebSocket, data: unknown) {
    try {
      ws.send(JSON.stringify(data));
    } catch {
      /* socket may already be closing; ignore */
    }
  }

  private broadcast(data: unknown, excludeWs?: WebSocket) {
    const msg = JSON.stringify(data);
    for (const ws of this.state.getWebSockets()) {
      if (ws === excludeWs) continue;
      try {
        ws.send(msg);
      } catch {
        /* ignore broken sockets, webSocketClose will clean up */
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string) {
    if (typeof message !== 'string') return;

    let data: any;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    const attachment = this.getAttachment(ws);

    switch (data.type) {
      case 'join': {
        attachment.name = String(data.name || 'Guest').slice(0, 20) || 'Guest';
        if (typeof data.x === 'number') attachment.x = data.x;
        if (typeof data.y === 'number') attachment.y = data.y;
        if (typeof data.z === 'number') attachment.z = data.z;
        ws.serializeAttachment(attachment);

        const blocks: [number, number, number, number][] = [];
        const list = await this.state.storage.list<number>({ prefix: 'b:' });
        for (const [key, value] of list) {
          const parts = key.split(':'); // ['b', x, y, z]
          blocks.push([Number(parts[1]), Number(parts[2]), Number(parts[3]), value]);
        }

        this.send(ws, {
          type: 'init',
          selfId: attachment.id,
          players: this.listOtherPlayers(attachment.id),
          blocks,
        });

        this.broadcast(
          {
            type: 'playerJoined',
            id: attachment.id,
            name: attachment.name,
            x: attachment.x,
            y: attachment.y,
            z: attachment.z,
            rot: attachment.rot,
          },
          ws
        );
        break;
      }

      case 'move': {
        if (
          typeof data.x !== 'number' ||
          typeof data.y !== 'number' ||
          typeof data.z !== 'number' ||
          typeof data.rot !== 'number'
        ) {
          return;
        }
        attachment.x = data.x;
        attachment.y = data.y;
        attachment.z = data.z;
        attachment.rot = data.rot;
        ws.serializeAttachment(attachment);

        this.broadcast(
          { type: 'playerMoved', id: attachment.id, x: data.x, y: data.y, z: data.z, rot: data.rot },
          ws
        );
        break;
      }

      case 'block': {
        const { x, y, z, blockType } = data;
        if (
          typeof x !== 'number' ||
          typeof y !== 'number' ||
          typeof z !== 'number' ||
          typeof blockType !== 'number'
        ) {
          return;
        }
        // blockType 0 means "removed / air"
        await this.state.storage.put(`b:${x}:${y}:${z}`, blockType);
        this.broadcast({ type: 'blockUpdate', x, y, z, blockType });
        break;
      }

      case 'chat': {
        const text = String(data.text || '').slice(0, 200).trim();
        if (!text) return;
        this.broadcast({ type: 'chat', name: attachment.name, text });
        break;
      }
    }
  }

  async webSocketClose(ws: WebSocket) {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    if (attachment) {
      this.broadcast({ type: 'playerLeft', id: attachment.id }, ws);
    }
  }

  async webSocketError(ws: WebSocket) {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    if (attachment) {
      this.broadcast({ type: 'playerLeft', id: attachment.id }, ws);
    }
  }
}
