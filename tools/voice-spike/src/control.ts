import { nextVoiceVisibility, nextDelivery, type Vec3, type VoiceRange } from '@su/contracts';
import type { Move, Role } from './protocol';

export interface Member {
  id: string;
  name: string;
  role: Role;
}
export interface Reach {
  visible: boolean;
  allowed: boolean;
  d3D: number;
  dXZ: number;
}

/** Only this server-side adapter can write coordinates. Names retain positions across new WS sessions. */
export class Control {
  readonly positions = new Map<string, Vec3>();
  readonly muted = new Set<string>();
  private readonly history = new Map<string, Reach>();
  private scenario?: NodeJS.Timeout;
  tick = 0;
  constructor(
    readonly members: Map<string, Member>,
    readonly range: VoiceRange,
  ) {}

  position(name: string): Vec3 {
    return this.positions.get(name) ?? { x: 0, y: 0, z: 0 };
  }
  move(moves: Move[]) {
    if (!Array.isArray(moves) || !moves.length || moves.length > 20)
      throw Error('INVALID_POSITIONS');
    const changes = moves.map((move) => {
      if (![move.x, move.y, move.z].every(Number.isFinite)) throw Error('INVALID_POSITION');
      const matches = [...this.members.values()].filter((p) =>
        'peerId' in move ? p.id === move.peerId : p.role === move.role,
      );
      if (!matches.length) throw Error('UNKNOWN_PEER');
      return { matches, position: { x: move.x, y: move.y, z: move.z } };
    });
    for (const { matches, position } of changes)
      for (const p of matches) this.positions.set(p.name, position);
    return { at: Date.now(), tick: this.tick };
  }
  refresh(members: Member[]) {
    this.tick++;
    for (const listener of members)
      for (const speaker of members) {
        if (listener === speaker) continue;
        const key = listener.id + '/' + speaker.id,
          prev = this.history.get(key);
        const a = this.position(listener.name),
          b = this.position(speaker.name);
        const dXZ = Math.hypot(a.x - b.x, a.z - b.z),
          d3D = Math.hypot(dXZ, a.y - b.y);
        const visible = nextVoiceVisibility(prev?.visible ?? false, dXZ);
        this.history.set(key, {
          visible,
          dXZ,
          d3D,
          allowed: nextDelivery(prev?.allowed ?? false, d3D, visible, this.range),
        });
      }
  }
  reach(listener: string, speaker: string) {
    return this.history.get(listener + '/' + speaker);
  }
  drop(id: string) {
    for (const key of this.history.keys())
      if (key.startsWith(id + '/') || key.endsWith('/' + id)) this.history.delete(key);
  }
  startScenario(name: string) {
    if (name !== 'distance') throw Error('UNKNOWN_SCENARIO');
    const peers = [...this.members.values()];
    const a = peers.find((p) => p.role === 'speaker'),
      [b, c] = peers.filter((p) => p.role === 'listener');
    if (!a || !b || !c) throw Error('NEED_ONE_SPEAKER_TWO_LISTENERS');
    this.stopScenario();
    const steps = [3, 10, 15, 20, 25, 30, 35, 36, 33, 30, 10, 3];
    let index = 0;
    const step = () => {
      if (![a, b, c].every((p) => this.members.has(p.id)) || index === steps.length)
        return this.stopScenario();
      this.move([
        { peerId: a.id, x: 0, y: 0, z: 0 },
        { peerId: b.id, x: 3, y: 0, z: 0 },
        { peerId: c.id, x: steps[index++], y: 0, z: 0 },
      ]);
    };
    step();
    this.scenario = setInterval(step, 3000);
  }
  stopScenario() {
    clearInterval(this.scenario);
  }
}
